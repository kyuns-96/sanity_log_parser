/** Keeps a control the same width while its text changes, by reserving room for its longest text.
 * Pass every candidate when the longest one differs between Korean and English. */
export function StableLabel({ reserve, align, children }: { reserve: string | string[]; align?: 'start' | 'end'; children: React.ReactNode }) {
  return <span className="stable-label" style={align && { justifyItems: align }} data-reserve={typeof reserve === 'string' ? reserve : reserve.join('\n')}><span>{children}</span></span>
}
