import { LoaderCircle } from 'lucide-react'
import { Button } from '../components/workspace'
import { useTranslation } from 'react-i18next'

interface ResultSearchBarProps {
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  /** The search the shown result was made with. */
  applied: string
  onSearch: (search: string) => void
  loading: boolean
  page: { offset: number; limit: number; total: number; unit: string } | null
  onPage: (offset: number) => void
}

/** Search, progress and paging in one bar of fixed height, so the table below never moves while a result loads. */
export function ResultSearchBar({ label, placeholder, value, onChange, applied, onSearch, loading, page, onPage }: ResultSearchBarProps) {
  const { t } = useTranslation()
  const paged = !!page && (!!applied || page.total > page.limit)
  const last = page ? Math.min(page.offset + page.limit, page.total) : 0
  return (
    <form className="result-search" onSubmit={event => { event.preventDefault(); onSearch(value.trim()) }}>
      <div className="result-search-head">
        <span>{label}</span>
        <p role="status">
          {loading ? <><LoaderCircle size={14} className="spin" />{t('조회 중…')}</>
            : !paged ? null
              : page.total ? `${(page.offset + 1).toLocaleString()}–${last.toLocaleString()} / ${page.total.toLocaleString()}${page.unit}` : t('검색 조건에 맞는 경로가 없습니다.')}
        </p>
        {paged && page.total > page.limit && <>
          <Button type="button" variant="outline" size="xs" disabled={loading || page.offset === 0} onClick={() => onPage(Math.max(0, page.offset - page.limit))}>{t('이전')}</Button>
          <Button type="button" variant="outline" size="xs" disabled={loading || last >= page.total} onClick={() => onPage(page.offset + page.limit)}>{t('다음')}</Button>
        </>}
      </div>
      <div className="result-search-row">
        <input type="search" aria-label={label} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} autoComplete="off" spellCheck={false} />
        <Button type="submit" disabled={loading}>{t('검색')}</Button>
        <Button type="button" variant="outline" disabled={loading || !applied} onClick={() => { onChange(''); onSearch('') }}>{t('검색 해제')}</Button>
      </div>
    </form>
  )
}
