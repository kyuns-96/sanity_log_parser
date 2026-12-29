/** Keeps a control the same width while its text changes, by reserving room for its longest text. */
export function StableLabel({ reserve, children }: { reserve: string; children: React.ReactNode }) {
  return <span className="stable-label" data-reserve={reserve}><span>{children}</span></span>
}
