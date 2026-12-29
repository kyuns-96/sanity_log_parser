/** Keeps a control the same width while its text changes, by reserving room for its longest text. */
export function StableLabel({ reserve, align, children }: { reserve: string; align?: 'start' | 'end'; children: React.ReactNode }) {
  return <span className="stable-label" style={align && { justifyItems: align }} data-reserve={reserve}><span>{children}</span></span>
}
