const formatterCache = new Map()

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

function dateTimeParts(epochMs, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs))
  const values = {}
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = part.value
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  }
}

function offsetAt(epochMs, timeZone) {
  const parts = dateTimeParts(epochMs, timeZone)
  const representedAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour === 24 ? 0 : parts.hour,
    parts.minute,
    parts.second,
  )
  return representedAsUtc - Math.floor(epochMs / 1000) * 1000
}

export function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export function localDateString(epochMs, timeZone) {
  const parts = dateTimeParts(epochMs, timeZone)
  const year = String(parts.year).padStart(4, "0")
  const month = String(parts.month).padStart(2, "0")
  const day = String(parts.day).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function addDays(dateString, delta) {
  const [year, month, day] = dateString.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day + delta))
  return date.toISOString().slice(0, 10)
}

export function dayStartMs(dateString, timeZone) {
  if (!isValidDateString(dateString)) throw new RangeError(`无效日期：${dateString}`)
  const [year, month, day] = dateString.split("-").map(Number)
  const utcMidnight = Date.UTC(year, month - 1, day)
  let candidate = utcMidnight - offsetAt(utcMidnight, timeZone)
  candidate = utcMidnight - offsetAt(candidate, timeZone)
  if (localDateString(candidate, timeZone) === dateString && localDateString(candidate - 1000, timeZone) !== dateString) {
    return candidate
  }

  let low = utcMidnight - 15 * 60 * 60 * 1000
  let high = utcMidnight + 15 * 60 * 60 * 1000
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (localDateString(middle, timeZone) >= dateString) high = middle
    else low = middle + 1
  }
  return low
}

export function dayWindowSeconds(dateString, timeZone) {
  const startMs = dayStartMs(dateString, timeZone)
  const nextStartMs = dayStartMs(addDays(dateString, 1), timeZone)
  return {
    start: Math.floor(startMs / 1000),
    end: Math.floor(nextStartMs / 1000) - 1,
  }
}

export function listDateRange(startDate, endDate) {
  const dates = []
  if (!isValidDateString(startDate) || !isValidDateString(endDate) || startDate > endDate) return dates
  for (let cursor = startDate; cursor <= endDate; cursor = addDays(cursor, 1)) {
    dates.push(cursor)
    if (dates.length > 4000) break
  }
  return dates
}

export function rangeEndingToday(rangeDays, timeZone, nowMs = Date.now()) {
  const endDate = localDateString(nowMs, timeZone)
  return {
    startDate: addDays(endDate, -(rangeDays - 1)),
    endDate,
  }
}
