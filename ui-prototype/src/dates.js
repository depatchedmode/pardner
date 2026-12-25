/**
 * Formats dates as `date.toLocaleString(undefined, options)` does, building the formatter once. That call builds a new
 * one each time it has options, which was most of the time spent drawing a long list. Make one for each drawing of a
 * list, not one for the page: the next drawing then follows a time zone changed since.
 */
export function dateFormat(options) {
  let format
  return date => Number.isFinite(date.getTime()) ? (format ??= new Intl.DateTimeFormat(undefined, options)).format(date) : 'Invalid Date'
}

const dayStart = date => new Date(date.getFullYear(), date.getMonth(), date.getDate())

/** Names the day a date falls on, as seen at `now`. */
export function dayHeadings(now = new Date()) {
  const day = { weekday: 'long', month: 'long', day: 'numeric' }
  const thisYear = dateFormat(day), otherYear = dateFormat({ ...day, year: 'numeric' })
  return date => {
    const days = Math.round((dayStart(now) - dayStart(date)) / 86400000)
    if (days === 0) return 'Today'
    if (days === 1) return 'Yesterday'
    return (date.getFullYear() === now.getFullYear() ? thisYear : otherYear)(date)
  }
}
