"""Restricted, sandboxed Python calculator for Floorplan Review / TOP Planning AI ``compute`` steps.

The OA AI planner lets the model emit ``{"mode": "compute", "code": "..."}`` when it needs exact
arithmetic, aggregation, or geometry (areas, distances, utilization, sums, averages, ...). Small
corporate LLMs are unreliable at mental math, so the code runs here and the result is fed back
into the next planning turn.

Security model (defense in depth):

1. The code is **never** passed to ``exec``/``eval``/``compile``. It is parsed with ``ast`` and run
   by a small tree-walking interpreter that implements only an allowlisted subset of Python.
2. Names, attributes, parameters, and keywords starting with ``_`` are rejected. Attribute access
   is allowed only for allowlisted methods/data attributes on *exact* builtin types and on
   allowlisted module proxies (``math``, ``statistics``, ``itertools``, ``collections``,
   ``functools``). No classes, generators, ``global``/``nonlocal``, ``with``, or other imports.
3. Only allowlisted builtins are reachable (no ``open``, ``getattr``, ``type``, ``vars``, ...).
   Sandbox aborts (step budget, depth, size) derive from ``BaseException`` so user
   ``try``/``except`` blocks cannot swallow them, and bare ``except:`` is rejected.
4. A step budget, call-depth limit, and int/sequence size guards bound CPU and memory.
5. Execution happens in a short-lived isolated child interpreter (``python -I -S``) with an empty
   environment, ``RLIMIT_CPU``/``RLIMIT_AS``/``RLIMIT_FSIZE``/``RLIMIT_NOFILE``/``RLIMIT_NPROC``
   and a wall-clock timeout, so the OA server process, DB handles, and tokens are never exposed.
   Concurrent sandboxes are capped with a semaphore.

This file must only import the Python standard library because the child runs it as a script in
isolated mode (no project packages or site-packages on ``sys.path``).
"""
from __future__ import annotations

import ast
import collections
import functools
import itertools
import json
import logging
import math
import operator
import os
import statistics
import subprocess
import sys
import threading
from typing import Any

MAX_CODE_CHARS = 6000
MAX_STEPS = 400_000
MAX_CALL_DEPTH = 48
MAX_SEQ_LEN = 2_000_000
MAX_INT_BITS = 16_384
MAX_STDOUT_CHARS = 4000
MAX_RESULT_ITEMS = 200
MAX_RESULT_STR = 2000
MAX_INPUT_BYTES = 512 * 1024

CHILD_CPU_SECONDS = 4
CHILD_MEMORY_BYTES = 512 * 1024 * 1024
CHILD_WALL_TIMEOUT_S = 6.0
MAX_CONCURRENT_SANDBOXES = 4
_SEMAPHORE_WAIT_S = 8.0

_LOG = logging.getLogger(__name__)
_SANDBOX_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_SANDBOXES)
_DISABLE_ENV = "OA_FLOORPLAN_AI_PYTHON_DISABLED"


# ---------------------------------------------------------------------------
# Errors & control-flow signals
# ---------------------------------------------------------------------------

class SandboxValidationError(Exception):
    """Static validation failure (disallowed syntax / names). Reported to the model to self-correct."""


class _Abort(BaseException):
    """Budget / limit violation. BaseException so user ``except Exception`` cannot catch it."""


class _ReturnSignal(BaseException):
    def __init__(self, value: Any) -> None:
        super().__init__()
        self.value = value


class _BreakSignal(BaseException):
    pass


class _ContinueSignal(BaseException):
    pass


# ---------------------------------------------------------------------------
# Allowlists
# ---------------------------------------------------------------------------

_ALLOWED_NODES: tuple[type, ...] = (
    ast.Module, ast.Expr, ast.Assign, ast.AugAssign, ast.AnnAssign, ast.For, ast.While, ast.If,
    ast.Break, ast.Continue, ast.Pass, ast.FunctionDef, ast.Return, ast.Lambda, ast.Delete,
    ast.Assert, ast.Raise, ast.Try, ast.ExceptHandler, ast.Import, ast.ImportFrom, ast.alias,
    ast.BoolOp, ast.BinOp, ast.UnaryOp, ast.IfExp, ast.Dict, ast.Set, ast.List, ast.Tuple,
    ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.comprehension, ast.Compare,
    ast.Call, ast.keyword, ast.Constant, ast.Name, ast.Attribute, ast.Subscript, ast.Slice,
    ast.Starred, ast.JoinedStr, ast.FormattedValue, ast.NamedExpr, ast.arguments, ast.arg,
    ast.Load, ast.Store, ast.Del,
    ast.And, ast.Or, ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow,
    ast.LShift, ast.RShift, ast.BitOr, ast.BitXor, ast.BitAnd, ast.UAdd, ast.USub, ast.Not,
    ast.Invert, ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Is, ast.IsNot, ast.In,
    ast.NotIn,
)

_BIN_OPS: dict[type, Any] = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod,
    ast.Pow: operator.pow, ast.LShift: operator.lshift, ast.RShift: operator.rshift,
    ast.BitOr: operator.or_, ast.BitXor: operator.xor, ast.BitAnd: operator.and_,
}
_UNARY_OPS: dict[type, Any] = {
    ast.UAdd: operator.pos, ast.USub: operator.neg, ast.Not: operator.not_, ast.Invert: operator.invert,
}
_CMP_OPS: dict[type, Any] = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt, ast.LtE: operator.le,
    ast.Gt: operator.gt, ast.GtE: operator.ge, ast.Is: operator.is_, ast.IsNot: operator.is_not,
    ast.In: lambda a, b: a in b, ast.NotIn: lambda a, b: a not in b,
}

_STR_METHODS = frozenset({
    "lower", "upper", "strip", "lstrip", "rstrip", "split", "rsplit", "splitlines", "join",
    "replace", "startswith", "endswith", "find", "rfind", "index", "rindex", "count", "isdigit",
    "isalpha", "isalnum", "isspace", "isupper", "islower", "isnumeric", "isdecimal", "title",
    "capitalize", "casefold", "swapcase", "zfill", "ljust", "rjust", "center", "partition",
    "rpartition", "removeprefix", "removesuffix",
})
_LIST_METHODS = frozenset({
    "append", "extend", "insert", "pop", "remove", "index", "count", "sort", "reverse", "copy", "clear",
})
_DICT_METHODS = frozenset({
    "get", "keys", "values", "items", "pop", "popitem", "setdefault", "update", "copy", "clear",
})
_SET_METHODS = frozenset({
    "add", "discard", "remove", "pop", "union", "intersection", "difference",
    "symmetric_difference", "issubset", "issuperset", "isdisjoint", "update",
    "intersection_update", "difference_update", "copy", "clear",
})
_FROZENSET_METHODS = frozenset({
    "union", "intersection", "difference", "symmetric_difference", "issubset", "issuperset",
    "isdisjoint", "copy",
})
_COUNTER_METHODS = _DICT_METHODS | frozenset({"most_common", "elements", "subtract", "total"})

_TYPE_METHODS: dict[type, frozenset[str]] = {
    str: _STR_METHODS,
    list: _LIST_METHODS,
    dict: _DICT_METHODS,
    set: _SET_METHODS,
    frozenset: _FROZENSET_METHODS,
    tuple: frozenset({"index", "count"}),
    int: frozenset({"bit_length", "conjugate"}),
    float: frozenset({"is_integer", "conjugate"}),
    complex: frozenset({"conjugate"}),
    collections.Counter: _COUNTER_METHODS,
    collections.defaultdict: _DICT_METHODS,
}
_TYPE_DATA_ATTRS: dict[type, frozenset[str]] = {
    int: frozenset({"real", "imag", "numerator", "denominator"}),
    float: frozenset({"real", "imag"}),
    complex: frozenset({"real", "imag"}),
    bool: frozenset({"real", "imag"}),
}


class _ModuleProxy:
    """Read-only namespace exposing only allowlisted module members."""

    __slots__ = ("name", "members")

    def __init__(self, name: str, members: dict[str, Any]) -> None:
        self.name = name
        self.members = members

    def __repr__(self) -> str:
        return f"<module '{self.name}' (sandbox)>"


def _pick(module: Any, names: tuple[str, ...]) -> dict[str, Any]:
    return {n: getattr(module, n) for n in names if hasattr(module, n)}


def _safe_factorial(n: Any) -> int:
    if isinstance(n, int) and n > 5000:
        raise _Abort("math.factorial 인자가 너무 큽니다 (최대 5000).")
    return math.factorial(n)


def _safe_range(*args: Any) -> range:
    r = range(*args)
    if len(r) > MAX_SEQ_LEN:
        raise _Abort(f"range 길이가 한도({MAX_SEQ_LEN:,})를 초과했습니다.")
    return r


def _check_pow(base: Any, exp: Any) -> None:
    if isinstance(base, int) and isinstance(exp, int) and not isinstance(base, bool):
        if exp > 0 and abs(base) > 1 and base.bit_length() * exp > MAX_INT_BITS:
            raise _Abort("거듭제곱 결과 정수가 너무 큽니다.")


def _safe_pow(base: Any, exp: Any, mod: Any = None) -> Any:
    if mod is None:
        _check_pow(base, exp)
        return pow(base, exp)
    return pow(base, exp, mod)


_MATH_MEMBERS = _pick(math, (
    "pi", "e", "tau", "inf", "nan", "sqrt", "isqrt", "pow", "exp", "log", "log10", "log2", "log1p",
    "floor", "ceil", "trunc", "fabs", "fmod", "modf", "copysign", "hypot", "dist", "sin", "cos",
    "tan", "asin", "acos", "atan", "atan2", "sinh", "cosh", "tanh", "degrees", "radians",
    "isfinite", "isinf", "isnan", "isclose", "fsum", "prod", "gcd", "lcm", "comb", "perm",
    "remainder",
))
_MATH_MEMBERS["factorial"] = _safe_factorial
_MATH_MEMBERS["pow"] = math.pow

_STATISTICS_MEMBERS = _pick(statistics, (
    "mean", "fmean", "median", "median_low", "median_high", "median_grouped", "mode", "multimode",
    "pstdev", "stdev", "pvariance", "variance", "quantiles", "geometric_mean", "harmonic_mean",
    "correlation", "covariance", "linear_regression",
))
_ITERTOOLS_MEMBERS = _pick(itertools, (
    "combinations", "combinations_with_replacement", "permutations", "product", "accumulate",
    "chain", "groupby", "islice", "pairwise", "zip_longest", "starmap", "compress", "takewhile",
    "dropwhile", "filterfalse",
))
_COLLECTIONS_MEMBERS = {"Counter": collections.Counter, "defaultdict": collections.defaultdict}
_FUNCTOOLS_MEMBERS = {"reduce": functools.reduce}

_MODULES: dict[str, _ModuleProxy] = {
    "math": _ModuleProxy("math", _MATH_MEMBERS),
    "statistics": _ModuleProxy("statistics", _STATISTICS_MEMBERS),
    "itertools": _ModuleProxy("itertools", _ITERTOOLS_MEMBERS),
    "collections": _ModuleProxy("collections", _COLLECTIONS_MEMBERS),
    "functools": _ModuleProxy("functools", _FUNCTOOLS_MEMBERS),
}

_EXCEPTION_TYPES: dict[str, type] = {
    "Exception": Exception, "ValueError": ValueError, "TypeError": TypeError,
    "KeyError": KeyError, "IndexError": IndexError, "ZeroDivisionError": ZeroDivisionError,
    "ArithmeticError": ArithmeticError, "LookupError": LookupError, "RuntimeError": RuntimeError,
    "AssertionError": AssertionError, "OverflowError": OverflowError, "NameError": NameError,
    "AttributeError": AttributeError,
}

_BASE_BUILTINS: dict[str, Any] = {
    "abs": abs, "all": all, "any": any, "ascii": ascii, "bool": bool, "chr": chr, "dict": dict,
    "divmod": divmod, "enumerate": enumerate, "filter": filter, "float": float, "format": format,
    "frozenset": frozenset, "int": int, "isinstance": isinstance, "iter": iter, "len": len,
    "list": list, "map": map, "max": max, "min": min, "next": next, "ord": ord, "pow": _safe_pow,
    "range": _safe_range, "repr": repr, "reversed": reversed, "round": round, "set": set,
    "sorted": sorted, "str": str, "sum": sum, "tuple": tuple, "zip": zip, "complex": complex,
    **_EXCEPTION_TYPES,
}


def _collect_allowed_callables() -> set[int]:
    ids: set[int] = set()
    for v in _BASE_BUILTINS.values():
        if callable(v):
            ids.add(id(v))
    for mod in _MODULES.values():
        for v in mod.members.values():
            if callable(v):
                ids.add(id(v))
    return ids


_ALLOWED_CALLABLE_IDS = _collect_allowed_callables()


# ---------------------------------------------------------------------------
# Static validation
# ---------------------------------------------------------------------------

def _bad_name(name: str | None) -> bool:
    return bool(name) and name != "_" and name.startswith("_")


def validate_sandbox_code(code: str) -> ast.Module:
    """Parse and statically validate code against the sandbox allowlist."""
    if not isinstance(code, str) or not code.strip():
        raise SandboxValidationError("실행할 코드가 비어 있습니다.")
    if len(code) > MAX_CODE_CHARS:
        raise SandboxValidationError(f"코드가 너무 깁니다 (최대 {MAX_CODE_CHARS}자).")
    try:
        tree = ast.parse(code, mode="exec")
    except SyntaxError as exc:
        raise SandboxValidationError(f"문법 오류 (line {exc.lineno}): {exc.msg}") from None
    except (RecursionError, MemoryError, ValueError):
        raise SandboxValidationError("코드 구조가 너무 깊거나 복잡합니다.") from None

    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_NODES):
            raise SandboxValidationError(
                f"허용되지 않는 문법입니다: {type(node).__name__} (line {getattr(node, 'lineno', '?')})"
            )
        if isinstance(node, ast.Name) and _bad_name(node.id):
            raise SandboxValidationError(f"'_'로 시작하는 이름은 사용할 수 없습니다: {node.id}")
        if isinstance(node, ast.Attribute):
            if node.attr.startswith("_"):
                raise SandboxValidationError(f"'_'로 시작하는 속성은 사용할 수 없습니다: .{node.attr}")
            if not isinstance(node.ctx, ast.Load):
                raise SandboxValidationError("속성에 값을 대입하거나 삭제할 수 없습니다.")
        if isinstance(node, ast.FunctionDef):
            if node.decorator_list:
                raise SandboxValidationError("데코레이터는 사용할 수 없습니다.")
            if _bad_name(node.name):
                raise SandboxValidationError(f"'_'로 시작하는 함수 이름은 사용할 수 없습니다: {node.name}")
        if isinstance(node, ast.arg) and _bad_name(node.arg):
            raise SandboxValidationError(f"'_'로 시작하는 인자 이름은 사용할 수 없습니다: {node.arg}")
        if isinstance(node, ast.keyword) and node.arg is not None and _bad_name(node.arg):
            raise SandboxValidationError(f"'_'로 시작하는 키워드 인자는 사용할 수 없습니다: {node.arg}")
        if isinstance(node, ast.ExceptHandler):
            if node.type is None:
                raise SandboxValidationError("bare except:는 사용할 수 없습니다. except Exception:처럼 예외 타입을 지정하세요.")
            if node.name and _bad_name(node.name):
                raise SandboxValidationError(f"'_'로 시작하는 이름은 사용할 수 없습니다: {node.name}")
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name not in _MODULES:
                    raise SandboxValidationError(
                        f"'{alias.name}' 모듈은 사용할 수 없습니다. 허용 모듈: {', '.join(sorted(_MODULES))}"
                    )
                if alias.asname and _bad_name(alias.asname):
                    raise SandboxValidationError(f"'_'로 시작하는 이름은 사용할 수 없습니다: {alias.asname}")
        if isinstance(node, ast.ImportFrom):
            if node.level or node.module not in _MODULES:
                raise SandboxValidationError(
                    f"'{node.module}' 모듈은 사용할 수 없습니다. 허용 모듈: {', '.join(sorted(_MODULES))}"
                )
            members = _MODULES[node.module].members
            for alias in node.names:
                if alias.name == "*" or alias.name not in members:
                    raise SandboxValidationError(f"{node.module}.{alias.name}은(는) 허용되지 않습니다.")
                if alias.asname and _bad_name(alias.asname):
                    raise SandboxValidationError(f"'_'로 시작하는 이름은 사용할 수 없습니다: {alias.asname}")
        if isinstance(node, ast.Constant) and isinstance(node.value, bytes):
            raise SandboxValidationError("bytes 리터럴은 사용할 수 없습니다.")
    return tree


# ---------------------------------------------------------------------------
# Tree-walking interpreter
# ---------------------------------------------------------------------------

class _Scope:
    __slots__ = ("vars", "parent")

    def __init__(self, parent: "_Scope | None" = None, initial: dict[str, Any] | None = None) -> None:
        self.vars: dict[str, Any] = dict(initial) if initial else {}
        self.parent = parent

    def lookup(self, name: str) -> Any:
        scope: _Scope | None = self
        while scope is not None:
            if name in scope.vars:
                return scope.vars[name]
            scope = scope.parent
        raise NameError(f"name '{name}' is not defined")


class _UserFunction:
    __slots__ = ("interp", "name", "args", "body", "scope", "defaults", "kw_defaults", "is_lambda")

    def __init__(self, interp: "_Interpreter", name: str, args: ast.arguments, body: Any,
                 scope: _Scope, defaults: list[Any], kw_defaults: list[Any], is_lambda: bool) -> None:
        self.interp = interp
        self.name = name
        self.args = args
        self.body = body
        self.scope = scope
        self.defaults = defaults
        self.kw_defaults = kw_defaults
        self.is_lambda = is_lambda

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        return self.interp.call_user_function(self, args, kwargs)

    def __repr__(self) -> str:
        return f"<function {self.name}>"


class _BoundMethod:
    __slots__ = ("obj", "name")

    def __init__(self, obj: Any, name: str) -> None:
        self.obj = obj
        self.name = name

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        return getattr(self.obj, self.name)(*args, **kwargs)

    def __repr__(self) -> str:
        owner = self.obj.__name__ if isinstance(self.obj, type) else type(self.obj).__name__
        return f"<method {owner}.{self.name}>"


class _Interpreter:
    def __init__(self, max_steps: int = MAX_STEPS) -> None:
        self.max_steps = max_steps
        self.steps = 0
        self.depth = 0
        self.stdout: list[str] = []
        self.stdout_chars = 0
        self.stdout_truncated = False
        builtins = dict(_BASE_BUILTINS)
        builtins["print"] = self._print
        self.allowed_callable_ids = set(_ALLOWED_CALLABLE_IDS)
        self.allowed_callable_ids.add(id(builtins["print"]))
        self._print_ref = builtins["print"]
        self.builtins_scope = _Scope(None, builtins)

    # -- helpers -----------------------------------------------------------
    def _tick(self) -> None:
        self.steps += 1
        if self.steps > self.max_steps:
            raise _Abort(f"계산 단계 한도({self.max_steps:,})를 초과했습니다. 반복 범위를 줄이세요.")

    def _print(self, *args: Any, sep: Any = " ", end: Any = "\n") -> None:
        if self.stdout_truncated:
            return
        text = (sep if isinstance(sep, str) else " ").join(str(a) for a in args) + (end if isinstance(end, str) else "\n")
        remaining = MAX_STDOUT_CHARS - self.stdout_chars
        if len(text) > remaining:
            text = text[:max(0, remaining)]
            self.stdout_truncated = True
        self.stdout.append(text)
        self.stdout_chars += len(text)

    @staticmethod
    def _guard(value: Any) -> Any:
        if isinstance(value, int) and not isinstance(value, bool):
            if value.bit_length() > MAX_INT_BITS:
                raise _Abort("정수 결과가 너무 큽니다.")
        elif isinstance(value, (str, list, tuple, bytes)):
            if len(value) > MAX_SEQ_LEN:
                raise _Abort("문자열/리스트 결과가 너무 큽니다.")
        return value

    def _check_callable(self, fn: Any) -> None:
        if isinstance(fn, (_UserFunction, _BoundMethod)):
            return
        if id(fn) in self.allowed_callable_ids:
            return
        raise TypeError(f"'{type(fn).__name__}' 객체는 호출이 허용되지 않습니다.")

    # -- entry -------------------------------------------------------------
    def run(self, tree: ast.Module, inputs: dict[str, Any]) -> tuple[Any, bool]:
        module_scope = _Scope(self.builtins_scope, inputs)
        last_value: Any = None
        has_last = False
        try:
            for stmt in tree.body:
                if isinstance(stmt, ast.Expr):
                    last_value = self.eval(stmt.value, module_scope)
                    has_last = not (isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name) and stmt.value.func.id == "print")
                else:
                    self.exec_stmt(stmt, module_scope)
                    has_last = False
        except _ReturnSignal as ret:
            return ret.value, True
        except (_BreakSignal, _ContinueSignal):
            raise SandboxValidationError("break/continue는 반복문 안에서만 사용할 수 있습니다.") from None
        if "result" in module_scope.vars:
            return module_scope.vars["result"], True
        return last_value, has_last

    # -- statements --------------------------------------------------------
    def exec_block(self, body: list[ast.stmt], scope: _Scope) -> None:
        for stmt in body:
            self.exec_stmt(stmt, scope)

    def exec_stmt(self, node: ast.stmt, scope: _Scope) -> None:
        self._tick()
        if isinstance(node, ast.Expr):
            self.eval(node.value, scope)
        elif isinstance(node, ast.Assign):
            value = self.eval(node.value, scope)
            for target in node.targets:
                self.assign(target, value, scope)
        elif isinstance(node, ast.AnnAssign):
            if node.value is not None:
                self.assign(node.target, self.eval(node.value, scope), scope)
        elif isinstance(node, ast.AugAssign):
            self.exec_augassign(node, scope)
        elif isinstance(node, ast.If):
            if self.eval(node.test, scope):
                self.exec_block(node.body, scope)
            else:
                self.exec_block(node.orelse, scope)
        elif isinstance(node, ast.For):
            self.exec_for(node, scope)
        elif isinstance(node, ast.While):
            self.exec_while(node, scope)
        elif isinstance(node, ast.Break):
            raise _BreakSignal()
        elif isinstance(node, ast.Continue):
            raise _ContinueSignal()
        elif isinstance(node, ast.Pass):
            return
        elif isinstance(node, ast.FunctionDef):
            scope.vars[node.name] = self.make_function(node.name, node.args, node.body, scope, False)
        elif isinstance(node, ast.Return):
            raise _ReturnSignal(self.eval(node.value, scope) if node.value is not None else None)
        elif isinstance(node, ast.Delete):
            for target in node.targets:
                self.delete(target, scope)
        elif isinstance(node, ast.Assert):
            if not self.eval(node.test, scope):
                msg = self.eval(node.msg, scope) if node.msg is not None else None
                raise AssertionError(msg) if msg is not None else AssertionError()
        elif isinstance(node, ast.Raise):
            self.exec_raise(node, scope)
        elif isinstance(node, ast.Try):
            self.exec_try(node, scope)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                scope.vars[alias.asname or alias.name] = _MODULES[alias.name]
        elif isinstance(node, ast.ImportFrom):
            members = _MODULES[str(node.module)].members
            for alias in node.names:
                scope.vars[alias.asname or alias.name] = members[alias.name]
        else:  # pragma: no cover - guarded by static validation
            raise SandboxValidationError(f"허용되지 않는 문장: {type(node).__name__}")

    def exec_augassign(self, node: ast.AugAssign, scope: _Scope) -> None:
        target = node.target
        rhs = self.eval(node.value, scope)
        if isinstance(target, ast.Name):
            cur = scope.lookup(target.id)
            scope.vars[target.id] = self.binop(type(node.op), cur, rhs)
        elif isinstance(target, ast.Subscript):
            obj = self.eval(target.value, scope)
            key = self.eval(target.slice, scope)
            obj[key] = self.binop(type(node.op), obj[key], rhs)
        else:
            raise SandboxValidationError("지원하지 않는 복합 대입 대상입니다.")

    def exec_for(self, node: ast.For, scope: _Scope) -> None:
        iterable = self.eval(node.iter, scope)
        broke = False
        for item in iterable:
            self._tick()
            self.assign(node.target, item, scope)
            try:
                self.exec_block(node.body, scope)
            except _BreakSignal:
                broke = True
                break
            except _ContinueSignal:
                continue
        if not broke:
            self.exec_block(node.orelse, scope)

    def exec_while(self, node: ast.While, scope: _Scope) -> None:
        broke = False
        while self.eval(node.test, scope):
            self._tick()
            try:
                self.exec_block(node.body, scope)
            except _BreakSignal:
                broke = True
                break
            except _ContinueSignal:
                continue
        if not broke:
            self.exec_block(node.orelse, scope)

    def exec_raise(self, node: ast.Raise, scope: _Scope) -> None:
        if node.exc is None:
            raise RuntimeError("re-raise는 지원하지 않습니다.")
        exc = self.eval(node.exc, scope)
        if isinstance(exc, type) and issubclass(exc, Exception) and exc in _EXCEPTION_TYPES.values():
            raise exc()
        if isinstance(exc, Exception):
            raise exc
        raise TypeError("Exception 계열만 raise할 수 있습니다.")

    def _resolve_handler_types(self, expr: ast.expr, scope: _Scope) -> tuple[type, ...]:
        value = self.eval(expr, scope)
        items = value if isinstance(value, tuple) else (value,)
        out: list[type] = []
        for item in items:
            if not (isinstance(item, type) and issubclass(item, Exception)):
                raise TypeError("except에는 Exception 계열 타입만 사용할 수 있습니다.")
            out.append(item)
        return tuple(out)

    def exec_try(self, node: ast.Try, scope: _Scope) -> None:
        try:
            try:
                self.exec_block(node.body, scope)
            except Exception as exc:  # user-level errors only; sandbox aborts are BaseException
                for handler in node.handlers:
                    types = self._resolve_handler_types(handler.type, scope)  # type: ignore[arg-type]
                    if isinstance(exc, types):
                        if handler.name:
                            scope.vars[handler.name] = exc
                        self.exec_block(handler.body, scope)
                        break
                else:
                    raise
            else:
                self.exec_block(node.orelse, scope)
        finally:
            self.exec_block(node.finalbody, scope)

    # -- assignment --------------------------------------------------------
    def assign(self, target: ast.expr, value: Any, scope: _Scope) -> None:
        if isinstance(target, ast.Name):
            scope.vars[target.id] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            self.assign_unpack(target.elts, value, scope)
        elif isinstance(target, ast.Subscript):
            obj = self.eval(target.value, scope)
            key = self.eval(target.slice, scope)
            obj[key] = value
        else:
            raise SandboxValidationError(f"지원하지 않는 대입 대상입니다: {type(target).__name__}")

    def assign_unpack(self, elts: list[ast.expr], value: Any, scope: _Scope) -> None:
        items = list(value)
        star_idx = next((i for i, e in enumerate(elts) if isinstance(e, ast.Starred)), None)
        if star_idx is None:
            if len(items) != len(elts):
                raise ValueError(f"unpack 개수 불일치: {len(elts)}개 필요, {len(items)}개 제공")
            for elt, item in zip(elts, items):
                self.assign(elt, item, scope)
            return
        n_after = len(elts) - star_idx - 1
        if len(items) < star_idx + n_after:
            raise ValueError("unpack할 값이 부족합니다.")
        for elt, item in zip(elts[:star_idx], items[:star_idx]):
            self.assign(elt, item, scope)
        star_elt = elts[star_idx]
        assert isinstance(star_elt, ast.Starred)
        self.assign(star_elt.value, items[star_idx:len(items) - n_after], scope)
        for elt, item in zip(elts[star_idx + 1:], items[len(items) - n_after:]):
            self.assign(elt, item, scope)

    def delete(self, target: ast.expr, scope: _Scope) -> None:
        if isinstance(target, ast.Name):
            if target.id not in scope.vars:
                raise NameError(f"name '{target.id}' is not defined")
            del scope.vars[target.id]
        elif isinstance(target, ast.Subscript):
            obj = self.eval(target.value, scope)
            del obj[self.eval(target.slice, scope)]
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self.delete(elt, scope)
        else:
            raise SandboxValidationError("지원하지 않는 del 대상입니다.")

    # -- functions ---------------------------------------------------------
    def make_function(self, name: str, args: ast.arguments, body: Any, scope: _Scope, is_lambda: bool) -> _UserFunction:
        defaults = [self.eval(d, scope) for d in args.defaults]
        kw_defaults = [self.eval(d, scope) if d is not None else _MISSING for d in args.kw_defaults]
        return _UserFunction(self, name, args, body, scope, defaults, kw_defaults, is_lambda)

    def call_user_function(self, fn: _UserFunction, args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        self.depth += 1
        if self.depth > MAX_CALL_DEPTH:
            self.depth -= 1
            raise _Abort(f"함수 호출 깊이 한도({MAX_CALL_DEPTH})를 초과했습니다.")
        try:
            local = _Scope(fn.scope, self.bind_arguments(fn, args, dict(kwargs)))
            if fn.is_lambda:
                return self.eval(fn.body, local)
            try:
                self.exec_block(fn.body, local)
            except _ReturnSignal as ret:
                return ret.value
            except (_BreakSignal, _ContinueSignal):
                raise SandboxValidationError("break/continue는 반복문 안에서만 사용할 수 있습니다.") from None
            return None
        finally:
            self.depth -= 1

    @staticmethod
    def bind_arguments(fn: _UserFunction, args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
        spec = fn.args
        params = [a.arg for a in (*spec.posonlyargs, *spec.args)]
        first_default = len(params) - len(fn.defaults)
        bound: dict[str, Any] = {}
        if len(args) > len(params) and spec.vararg is None:
            raise TypeError(f"{fn.name}() takes {len(params)} positional arguments but {len(args)} were given")
        for i, pname in enumerate(params):
            if i < len(args):
                bound[pname] = args[i]
            elif pname in kwargs:
                bound[pname] = kwargs.pop(pname)
            elif i >= first_default:
                bound[pname] = fn.defaults[i - first_default]
            else:
                raise TypeError(f"{fn.name}() missing required argument: '{pname}'")
        if spec.vararg is not None:
            bound[spec.vararg.arg] = tuple(args[len(params):])
        for j, kwarg in enumerate(spec.kwonlyargs):
            if kwarg.arg in kwargs:
                bound[kwarg.arg] = kwargs.pop(kwarg.arg)
            elif fn.kw_defaults[j] is not _MISSING:
                bound[kwarg.arg] = fn.kw_defaults[j]
            else:
                raise TypeError(f"{fn.name}() missing required keyword argument: '{kwarg.arg}'")
        if spec.kwarg is not None:
            bound[spec.kwarg.arg] = kwargs
        elif kwargs:
            raise TypeError(f"{fn.name}() got unexpected keyword argument(s): {', '.join(kwargs)}")
        return bound

    # -- expressions -------------------------------------------------------
    def binop(self, op_type: type, left: Any, right: Any) -> Any:
        if op_type is ast.Pow:
            _check_pow(left, right)
        elif op_type is ast.Mult:
            for seq, n in ((left, right), (right, left)):
                if isinstance(seq, (str, list, tuple)) and isinstance(n, int) and len(seq) * max(n, 0) > MAX_SEQ_LEN:
                    raise _Abort("반복 곱 결과가 너무 큽니다.")
        elif op_type is ast.LShift:
            if isinstance(right, int) and right > MAX_INT_BITS:
                raise _Abort("시프트 결과 정수가 너무 큽니다.")
        fn = _BIN_OPS.get(op_type)
        if fn is None:
            raise SandboxValidationError("지원하지 않는 연산자입니다.")
        return self._guard(fn(left, right))

    def eval(self, node: ast.expr, scope: _Scope) -> Any:
        self._tick()
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            return scope.lookup(node.id)
        if isinstance(node, ast.BinOp):
            return self.binop(type(node.op), self.eval(node.left, scope), self.eval(node.right, scope))
        if isinstance(node, ast.UnaryOp):
            return _UNARY_OPS[type(node.op)](self.eval(node.operand, scope))
        if isinstance(node, ast.BoolOp):
            is_and = isinstance(node.op, ast.And)
            value: Any = None
            for sub in node.values:
                value = self.eval(sub, scope)
                if is_and and not value:
                    return value
                if not is_and and value:
                    return value
            return value
        if isinstance(node, ast.Compare):
            left = self.eval(node.left, scope)
            for op, comp in zip(node.ops, node.comparators):
                right = self.eval(comp, scope)
                if not _CMP_OPS[type(op)](left, right):
                    return False
                left = right
            return True
        if isinstance(node, ast.IfExp):
            return self.eval(node.body, scope) if self.eval(node.test, scope) else self.eval(node.orelse, scope)
        if isinstance(node, ast.Call):
            return self.eval_call(node, scope)
        if isinstance(node, ast.Attribute):
            return self.eval_attribute(self.eval(node.value, scope), node.attr)
        if isinstance(node, ast.Subscript):
            return self.eval(node.value, scope)[self.eval(node.slice, scope)]
        if isinstance(node, ast.Slice):
            return slice(
                self.eval(node.lower, scope) if node.lower is not None else None,
                self.eval(node.upper, scope) if node.upper is not None else None,
                self.eval(node.step, scope) if node.step is not None else None,
            )
        if isinstance(node, ast.List):
            return self._guard(self.eval_elts(node.elts, scope))
        if isinstance(node, ast.Tuple):
            return self._guard(tuple(self.eval_elts(node.elts, scope)))
        if isinstance(node, ast.Set):
            return set(self.eval_elts(node.elts, scope))
        if isinstance(node, ast.Dict):
            out: dict[Any, Any] = {}
            for k, v in zip(node.keys, node.values):
                if k is None:
                    out.update(self.eval(v, scope))
                else:
                    out[self.eval(k, scope)] = self.eval(v, scope)
            return out
        if isinstance(node, ast.ListComp):
            return self._guard(self.eval_comprehension(node.generators, scope, lambda s: self.eval(node.elt, s)))
        if isinstance(node, ast.GeneratorExp):
            return iter(self.eval_comprehension(node.generators, scope, lambda s: self.eval(node.elt, s)))
        if isinstance(node, ast.SetComp):
            return set(self.eval_comprehension(node.generators, scope, lambda s: self.eval(node.elt, s)))
        if isinstance(node, ast.DictComp):
            pairs = self.eval_comprehension(
                node.generators, scope, lambda s: (self.eval(node.key, s), self.eval(node.value, s))
            )
            return dict(pairs)
        if isinstance(node, ast.Lambda):
            return self.make_function("<lambda>", node.args, node.body, scope, True)
        if isinstance(node, ast.JoinedStr):
            parts: list[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant):
                    parts.append(str(v.value))
                else:
                    parts.append(self.eval(v, scope))
            return self._guard("".join(parts))
        if isinstance(node, ast.FormattedValue):
            val = self.eval(node.value, scope)
            if node.conversion == 115:
                val = str(val)
            elif node.conversion == 114:
                val = repr(val)
            elif node.conversion == 97:
                val = ascii(val)
            spec = self.eval(node.format_spec, scope) if node.format_spec is not None else ""
            return format(val, spec)
        if isinstance(node, ast.NamedExpr):
            value = self.eval(node.value, scope)
            self.assign(node.target, value, scope)
            return value
        if isinstance(node, ast.Starred):
            raise SandboxValidationError("* 표현은 호출 인자/리스트/대입에서만 사용할 수 있습니다.")
        raise SandboxValidationError(f"지원하지 않는 표현식입니다: {type(node).__name__}")

    def eval_elts(self, elts: list[ast.expr], scope: _Scope) -> list[Any]:
        out: list[Any] = []
        for elt in elts:
            if isinstance(elt, ast.Starred):
                out.extend(self.eval(elt.value, scope))
            else:
                out.append(self.eval(elt, scope))
            if len(out) > MAX_SEQ_LEN:
                raise _Abort("리스트 결과가 너무 큽니다.")
        return out

    def eval_comprehension(self, generators: list[ast.comprehension], scope: _Scope, produce: Any) -> list[Any]:
        out: list[Any] = []
        comp_scope = _Scope(scope)

        def _walk(idx: int) -> None:
            if idx == len(generators):
                out.append(produce(comp_scope))
                if len(out) > MAX_SEQ_LEN:
                    raise _Abort("컴프리헨션 결과가 너무 큽니다.")
                return
            gen = generators[idx]
            if gen.is_async:
                raise SandboxValidationError("async 컴프리헨션은 사용할 수 없습니다.")
            iterable = self.eval(gen.iter, comp_scope if idx > 0 else scope)
            for item in iterable:
                self._tick()
                self.assign(gen.target, item, comp_scope)
                if all(self.eval(cond, comp_scope) for cond in gen.ifs):
                    _walk(idx + 1)

        _walk(0)
        return out

    def eval_call(self, node: ast.Call, scope: _Scope) -> Any:
        fn = self.eval(node.func, scope)
        self._check_callable(fn)
        args = self.eval_elts(node.args, scope)
        kwargs: dict[str, Any] = {}
        for kw in node.keywords:
            if kw.arg is None:
                mapping = self.eval(kw.value, scope)
                for key, val in dict(mapping).items():
                    if not isinstance(key, str) or _bad_name(key):
                        raise TypeError("허용되지 않는 키워드 인자입니다.")
                    kwargs[key] = val
            else:
                kwargs[kw.arg] = self.eval(kw.value, scope)
        return self._guard(fn(*args, **kwargs))

    @staticmethod
    def eval_attribute(obj: Any, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(f"'_'로 시작하는 속성은 사용할 수 없습니다: {name}")
        if isinstance(obj, _ModuleProxy):
            if name in obj.members:
                return obj.members[name]
            raise AttributeError(f"{obj.name}.{name}은(는) 허용되지 않습니다.")
        if isinstance(obj, type) and obj in _TYPE_METHODS:
            if name in _TYPE_METHODS[obj]:
                return _BoundMethod(obj, name)
            raise AttributeError(f"{obj.__name__}.{name}은(는) 허용되지 않습니다.")
        obj_type = type(obj)
        methods = _TYPE_METHODS.get(obj_type)
        if methods is not None and name in methods:
            return _BoundMethod(obj, name)
        data_attrs = _TYPE_DATA_ATTRS.get(obj_type)
        if data_attrs is not None and name in data_attrs:
            return getattr(obj, name)
        raise AttributeError(f"'{obj_type.__name__}' 객체의 '{name}' 속성은 허용되지 않습니다.")


_MISSING = object()


# ---------------------------------------------------------------------------
# Result serialization
# ---------------------------------------------------------------------------

MAX_RESULT_NODES = 3000


def _to_jsonable(value: Any, depth: int = 0, budget: list[int] | None = None) -> Any:
    """Convert a sandbox value into bounded JSON-safe data (item, depth, and total-node caps)."""
    if budget is None:
        budget = [MAX_RESULT_NODES]
    budget[0] -= 1
    if budget[0] < 0:
        return "…"
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if abs(value) < 2 ** 53 else str(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return str(value)
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_RESULT_STR else value[:MAX_RESULT_STR] + "…"
    if isinstance(value, complex):
        return str(value)
    if depth >= 6:
        return repr(value)[:200]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for i, (k, v) in enumerate(value.items()):
            if i >= MAX_RESULT_ITEMS or budget[0] <= 0:
                out["…"] = f"{len(value) - i}개 항목 생략"
                break
            out[str(k)[:200]] = _to_jsonable(v, depth + 1, budget)
        return out
    if isinstance(value, (list, tuple, set, frozenset, range)):
        head = list(itertools.islice(value, MAX_RESULT_ITEMS))
        if isinstance(value, (set, frozenset)):
            head.sort(key=repr)
        items: list[Any] = []
        for v in head:
            if budget[0] <= 0:
                break
            items.append(_to_jsonable(v, depth + 1, budget))
        if len(value) > len(items):
            items.append(f"… {len(value) - len(items)}개 항목 생략")
        return items
    if isinstance(value, (_UserFunction, _BoundMethod, _ModuleProxy)):
        return repr(value)
    if hasattr(value, "__next__"):
        return [_to_jsonable(v, depth + 1, budget) for v in itertools.islice(value, MAX_RESULT_ITEMS)]
    return repr(value)[:200]


def execute_sandbox_code(code: str, inputs: dict[str, Any] | None = None, *, max_steps: int = MAX_STEPS) -> dict[str, Any]:
    """Validate and interpret code in the *current* process. Use ``run_sandboxed_python`` from servers."""
    interp = _Interpreter(max_steps=max_steps)
    safe_inputs = {k: v for k, v in (inputs or {}).items() if isinstance(k, str) and not _bad_name(k)}
    try:
        tree = validate_sandbox_code(code)
        value, has_value = interp.run(tree, safe_inputs)
        out: dict[str, Any] = {"ok": True, "steps": interp.steps}
        if has_value:
            out["result"] = _to_jsonable(value)
    except SandboxValidationError as exc:
        out = {"ok": False, "error_type": "ValidationError", "error": str(exc)[:600], "steps": interp.steps}
    except _Abort as exc:
        out = {"ok": False, "error_type": "LimitExceeded", "error": str(exc)[:600], "steps": interp.steps}
    except RecursionError:
        out = {"ok": False, "error_type": "LimitExceeded", "error": "재귀/중첩 깊이 한도를 초과했습니다.", "steps": interp.steps}
    except MemoryError:
        out = {"ok": False, "error_type": "LimitExceeded", "error": "메모리 한도를 초과했습니다.", "steps": interp.steps}
    except Exception as exc:  # user-level runtime error; reported back to the model for self-correction
        out = {"ok": False, "error_type": type(exc).__name__, "error": str(exc)[:600], "steps": interp.steps}
    stdout = "".join(interp.stdout)
    if stdout:
        out["stdout"] = stdout + ("\n…(출력 생략)" if interp.stdout_truncated else "")
    return out


# ---------------------------------------------------------------------------
# Isolated child process runner
# ---------------------------------------------------------------------------

def _apply_child_rlimits(cpu_seconds: int, memory_bytes: int) -> None:
    try:
        import resource
    except ImportError:  # pragma: no cover - non-POSIX
        return
    limits = (
        ("RLIMIT_CPU", (cpu_seconds, cpu_seconds + 1)),
        ("RLIMIT_AS", (memory_bytes, memory_bytes)),
        ("RLIMIT_FSIZE", (0, 0)),
        ("RLIMIT_NOFILE", (16, 16)),
        ("RLIMIT_NPROC", (0, 0)),
        ("RLIMIT_CORE", (0, 0)),
    )
    for name, value in limits:
        res = getattr(resource, name, None)
        if res is None:
            continue
        try:
            soft, hard = resource.getrlimit(res)
            new_soft, new_hard = value
            if hard != resource.RLIM_INFINITY:
                new_hard = min(new_hard, hard)
                new_soft = min(new_soft, new_hard)
            resource.setrlimit(res, (new_soft, new_hard))
        except (ValueError, OSError):
            continue


def _child_main() -> int:
    _apply_child_rlimits(CHILD_CPU_SECONDS, CHILD_MEMORY_BYTES)
    sys.setrecursionlimit(3000)
    try:
        raw = sys.stdin.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            out: dict[str, Any] = {"ok": False, "error_type": "LimitExceeded", "error": "입력 데이터가 너무 큽니다."}
        else:
            req = json.loads(raw)
            inputs = req.get("inputs") if isinstance(req.get("inputs"), dict) else {}
            out = execute_sandbox_code(str(req.get("code") or ""), inputs)
    except MemoryError:
        out = {"ok": False, "error_type": "LimitExceeded", "error": "메모리 한도를 초과했습니다."}
    except Exception as exc:  # pragma: no cover - defensive
        out = {"ok": False, "error_type": "SandboxError", "error": f"샌드박스 입력 처리 실패: {type(exc).__name__}"}
    sys.stdout.write(json.dumps(out, ensure_ascii=False, allow_nan=False, default=str))
    sys.stdout.flush()
    return 0


def sandbox_enabled() -> bool:
    return os.environ.get(_DISABLE_ENV, "").strip().lower() not in {"1", "true", "yes", "on"}


def run_sandboxed_python(code: str, inputs: dict[str, Any] | None = None, *, timeout_s: float = CHILD_WALL_TIMEOUT_S) -> dict[str, Any]:
    """Run model-written code in an isolated, resource-limited child interpreter and return a JSON-safe result."""
    if not sandbox_enabled():
        return {"ok": False, "error_type": "Disabled", "error": "Python 계산 샌드박스가 비활성화되어 있습니다."}
    if not isinstance(code, str) or not code.strip():
        return {"ok": False, "error_type": "ValidationError", "error": "실행할 코드가 비어 있습니다."}
    if len(code) > MAX_CODE_CHARS:
        return {"ok": False, "error_type": "ValidationError", "error": f"코드가 너무 깁니다 (최대 {MAX_CODE_CHARS}자)."}
    try:
        payload = json.dumps({"code": code, "inputs": inputs or {}}, ensure_ascii=False, default=str).encode("utf-8")
    except (TypeError, ValueError):
        return {"ok": False, "error_type": "SandboxError", "error": "계산 입력 데이터를 직렬화하지 못했습니다."}
    if len(payload) > MAX_INPUT_BYTES:
        return {"ok": False, "error_type": "LimitExceeded", "error": "계산 입력 데이터가 너무 큽니다."}

    if not _SANDBOX_SEMAPHORE.acquire(timeout=_SEMAPHORE_WAIT_S):
        return {"ok": False, "error_type": "Busy", "error": "동시 계산 요청이 많아 잠시 후 다시 시도해 주세요."}
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-X", "utf8", os.path.abspath(__file__)],
            input=payload,
            capture_output=True,
            timeout=timeout_s,
            env={},
            cwd="/" if os.name == "posix" else None,
            close_fds=True,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error_type": "Timeout", "error": f"계산 시간 한도({timeout_s:.0f}초)를 초과했습니다."}
    except OSError:
        _LOG.exception("Failed to spawn Floorplan AI Python sandbox")
        return {"ok": False, "error_type": "SandboxError", "error": "계산 샌드박스를 시작하지 못했습니다."}
    finally:
        _SANDBOX_SEMAPHORE.release()

    if proc.returncode != 0:
        if proc.returncode < 0 and -proc.returncode in (24, 9):  # SIGXCPU / SIGKILL
            return {"ok": False, "error_type": "LimitExceeded", "error": "계산 CPU 시간 한도를 초과했습니다."}
        _LOG.warning("Floorplan AI Python sandbox exited with %s: %s", proc.returncode, proc.stderr[-400:])
        return {"ok": False, "error_type": "SandboxError", "error": "계산 샌드박스가 비정상 종료되었습니다."}
    try:
        result = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
    except ValueError:
        _LOG.warning("Floorplan AI Python sandbox returned invalid JSON")
        return {"ok": False, "error_type": "SandboxError", "error": "계산 결과를 해석하지 못했습니다."}
    if not isinstance(result, dict) or "ok" not in result:
        return {"ok": False, "error_type": "SandboxError", "error": "계산 결과 형식이 올바르지 않습니다."}
    return result


if __name__ == "__main__":
    sys.exit(_child_main())
