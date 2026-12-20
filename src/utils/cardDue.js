export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export function lastDayOfMonth(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0).getDate()
}

export function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function normalizeMonthKey(key) {
  if (!key) return null
  const [year, month] = String(key).split('-').map(Number)
  if (!year || !month) return String(key)
  return `${year}-${String(month).padStart(2, '0')}`
}

export function cycleValue(key) {
  if (!key) return 0
  const [year, month] = String(key).split('-').map(Number)
  return year * 12 + month
}

export function isCardWithoutBill(item) {
  const isCard = 'bill_amount' in item || !('amount' in item)
  return isCard && !(Number(item.bill_amount) > 0)
}

/**
 * A card whose current cycle was closed with nothing to pay (a nil statement,
 * or a credit balance). Nothing was paid, so no payment was recorded.
 */
export function isNilSettled(card) {
  return Boolean(card?.paid && card.settle_undo?.nil)
}

/** The amount a card bill adds to "bills to pay": a credit balance counts as 0. */
export function payableBill(card) {
  return card?.paid ? 0 : Math.max(0, Number(card?.bill_amount) || 0)
}

export function hasOpenedBillCycle(item) {
  return !item.paid && Boolean(item.settled_cycle) && cycleValue(item.bill_cycle) > cycleValue(item.settled_cycle)
}

export function getUpcomingDueCycleKey(dueDay, today = new Date()) {
  const day = Number(dueDay)
  if (!day) return null
  const year = today.getFullYear()
  const month = today.getMonth()
  const dueThisMonth = Math.min(day, lastDayOfMonth(year, month))
  if (today.getDate() <= dueThisMonth) return monthKey(today)
  return monthKey(new Date(year, month + 1, 1))
}

function startOfDay(date) {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d
}

export function dueDateInCycle(dueDay, cycleKey) {
  const day = Number(dueDay)
  if (!day || !cycleKey) return null
  const [year, month] = String(cycleKey).split('-').map(Number)
  const clamped = Math.min(day, lastDayOfMonth(year, month - 1))
  return startOfDay(new Date(year, month - 1, clamped))
}

export function getUpcomingDueDate(dueDay, today = new Date()) {
  const key = getUpcomingDueCycleKey(dueDay, today)
  return dueDateInCycle(dueDay, key)
}

export function daysUntilDueDay(dueDay, today = new Date()) {
  const next = getUpcomingDueDate(dueDay, today)
  if (!next) return 1000
  const t = startOfDay(today)
  return Math.round((next - t) / (1000 * 60 * 60 * 24))
}

export function dueSortKey(item, today = new Date()) {
  if (!item?.due_date) return 1000
  if (isCardWithoutBill(item)) return daysUntilDueDay(item.due_date, today)

  const upcoming = getUpcomingDueCycleKey(item.due_date, today)
  const billedCycle = item.bill_cycle
  if (hasOpenedBillCycle(item) || (!item.paid && billedCycle && upcoming && cycleValue(billedCycle) > cycleValue(upcoming))) {
    return daysBetween(today, dueDateInCycle(item.due_date, billedCycle))
  }
  const unpaid = !item.paid && ((item.bill_amount || item.amount || 0) > 0)
  if (unpaid && billedCycle && upcoming && cycleValue(billedCycle) < cycleValue(upcoming)) {
    return cycleValue(billedCycle) - cycleValue(upcoming)
  }
  return daysUntilDueDay(item.due_date, today)
}

export function compareUpcomingDue(a, b) {
  return dueSortKey(a) - dueSortKey(b)
}

export function nextCardCycleUpdates(card, today, monthChanged) {
  if (!card.paid) return null

  if (!card.due_date) {
    return monthChanged ? { paid: false } : null
  }

  const upcoming = getUpcomingDueCycleKey(card.due_date, today)
  const settled = card.settled_cycle || card.bill_cycle
  if (settled) {
    return upcoming && settled !== upcoming ? { paid: false } : null
  }

  const dueThisMonth = Math.min(Number(card.due_date), lastDayOfMonth(today.getFullYear(), today.getMonth()))
  return today.getDate() > dueThisMonth ? { paid: false } : null
}

export function daysBetween(a, b) {
  return Math.round((startOfDay(b) - startOfDay(a)) / (1000 * 60 * 60 * 24))
}

const dayInMonth = (year, monthIndex, day) => new Date(year, monthIndex, Math.min(day, lastDayOfMonth(year, monthIndex)))

/**
 * Days you get to pay after a statement: from the statement date to the first
 * due date after it, which can fall in the next month.
 * e.g. statement on the 25th, due on the 15th → about 20 days (not 10).
 * Measured on the most recent statement, so real month lengths are used.
 * Returns null unless both days are whole numbers from 1 to 31.
 */
export function statementToDueDays(statementDay, dueDay, today = new Date()) {
  const statement = Number(statementDay)
  const due = Number(dueDay)
  const isDay = (d) => Number.isInteger(d) && d >= 1 && d <= 31
  if (!isDay(statement) || !isDay(due)) return null

  const t = startOfDay(today)
  let statementDate = dayInMonth(t.getFullYear(), t.getMonth(), statement)
  if (statementDate > t) statementDate = dayInMonth(t.getFullYear(), t.getMonth() - 1, statement)

  let dueDate = dayInMonth(statementDate.getFullYear(), statementDate.getMonth(), due)
  if (dueDate <= statementDate) dueDate = dayInMonth(statementDate.getFullYear(), statementDate.getMonth() + 1, due)

  return daysBetween(statementDate, dueDate)
}

export function formatShortDate(date) {
  if (!date) return ''
  return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
}

export function formatDueCaption(date, daysOverdue = 0, today = new Date()) {
  if (!date) return '—'
  const dateStr = formatShortDate(date)
  if (daysOverdue > 0) {
    return `${dateStr} · Overdue by ${daysOverdue} day${daysOverdue === 1 ? '' : 's'}`
  }
  const days = daysBetween(today, date)
  if (days === 0) return `${dateStr} · Today`
  if (days === 1) return `${dateStr} · tomorrow`
  if (days > 1) return `${dateStr} · in ${days} days`
  return dateStr
}

export function getCardDueInfo(card, today = new Date()) {
  const dueDay = Number(card.due_date)
  const bill = Number(card.bill_amount) || 0

  if (card.paid) {
    const date = dueDay ? getUpcomingDueDate(dueDay, today) : null
    const nil = isNilSettled(card)
    return {
      status: nil ? 'nil_bill' : 'settled',
      date,
      daysOverdue: 0,
      caption: date ? formatDueCaption(date, 0, today) : (nil ? 'No bill' : 'Settled'),
    }
  }

  if (!dueDay) {
    return {
      status: bill > 0 ? 'upcoming' : 'no_bill',
      date: null,
      daysOverdue: 0,
      caption: 'No due date',
    }
  }

  const upcomingKey = getUpcomingDueCycleKey(dueDay, today)
  if (bill <= 0) {
    const date = dueDateInCycle(dueDay, upcomingKey)
    return { status: 'no_bill', date, daysOverdue: 0, caption: formatDueCaption(date, 0, today) }
  }

  const billed = card.bill_cycle
  const dueCycle = cycleValue(billed) > cycleValue(upcomingKey) ? billed : upcomingKey
  const dueDate = dueDateInCycle(dueDay, dueCycle)
  const isOverdue = billed && upcomingKey && cycleValue(billed) < cycleValue(upcomingKey)

  if (isOverdue) {
    const pastDue = dueDateInCycle(dueDay, billed)
    const daysOverdue = Math.max(1, daysBetween(pastDue, today))
    return {
      status: 'overdue',
      date: pastDue,
      daysOverdue,
      caption: formatDueCaption(pastDue, daysOverdue, today),
    }
  }

  const days = daysBetween(today, dueDate)
  let status = 'upcoming'
  if (days === 0) status = 'due_today'
  else if (days > 0 && days <= 3) status = 'due_soon'

  return {
    status,
    date: dueDate,
    daysOverdue: 0,
    caption: formatDueCaption(dueDate, 0, today),
  }
}

export const CARD_STATUS = {
  settled: { label: 'Settled', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  nil_bill: { label: 'No bill', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  overdue: { label: 'Overdue', className: 'bg-rose-50 text-rose-700 border-rose-200' },
  due_today: { label: 'Due today', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  due_soon: { label: 'Due soon', className: 'bg-orange-50 text-orange-700 border-orange-200' },
  no_bill: { label: 'Bill not set', className: 'bg-slate-50 text-slate-500 border-slate-200' },
  upcoming: { label: 'Upcoming', className: 'bg-indigo-50 text-indigo-700 border-indigo-100' },
}

export function cardRowClass(status) {
  if (status === 'overdue') return 'border-rose-200 bg-rose-50/30'
  if (status === 'due_today') return 'border-amber-200 bg-amber-50/40'
  if (status === 'due_soon') return 'border-orange-200'
  if (status === 'settled' || status === 'nil_bill') return 'border-emerald-100'
  return 'border-gray-200'
}

/**
 * Compute the current card anniversary period based on the fee month.
 * Indian banks track waiver spend on a 12-month cycle starting from the
 * anniversary/fee month — NOT calendar year or financial year.
 *
 * e.g. fee_month = "August" and today is Nov 2026:
 *   → period is Aug 2026 → Jul 2027 (current anniversary year)
 *
 * e.g. fee_month = "August" and today is May 2026:
 *   → period is Aug 2025 → Jul 2026 (still in previous anniversary year)
 */
export function getAnniversaryPeriod(feeMonthName, today = new Date()) {
  const feeMonthIndex = MONTH_NAMES.indexOf(feeMonthName)
  if (feeMonthIndex < 0) return null

  const currentMonthIdx = today.getMonth()
  const currentYear = today.getFullYear()
  const startYear = currentMonthIdx >= feeMonthIndex ? currentYear : currentYear - 1

  return {
    start: new Date(startYear, feeMonthIndex, 1),
    end: new Date(startYear + 1, feeMonthIndex, 1),
    label: `${MONTH_NAMES[feeMonthIndex].slice(0, 3)} ${startYear} – ${MONTH_NAMES[feeMonthIndex].slice(0, 3)} ${startYear + 1}`,
  }
}

export function getFeeWaiverInfo(card, today = new Date()) {
  if (!card || card.annual_fee_type !== 'paid') return null
  const feeMonth = card.fee_month || ''
  const currentMonth = MONTH_NAMES[today.getMonth()]
  const feeHitsThisMonth = feeMonth === currentMonth
  const waiver = Number(card.waiver_amount) || 0

  const period = getAnniversaryPeriod(feeMonth, today)

  // Ensure last_paid is counted in history if not yet migrated
  let history = card.payment_history || []
  if (card.last_paid_amount > 0 && card.last_paid_at && !history.some(p => p.paid_at === card.last_paid_at)) {
    history = [...history, { amount: Number(card.last_paid_amount), paid_at: card.last_paid_at }]
  }

  // Compute spend for CURRENT anniversary year only from payment history.
  // This auto-resets every year — no manual reset needed.
  let spent = 0
  if (period && history.length) {
    spent = history
      .filter(p => {
        const d = new Date(p.paid_at)
        return !isNaN(d) && d >= period.start && d < period.end
      })
      .reduce((sum, p) => sum + (p.amount || 0), 0)
  } else if (!period) {
    // No fee_month set — fall back to total_paid as best effort
    spent = Number(card.total_paid) || 0
  }
  // If period exists but no payment_history entries yet, spent is 0 (accurate)

  const remaining = Math.max(0, waiver - spent)
  const met = waiver > 0 && spent >= waiver
  const pct = waiver > 0 ? Math.min(100, Math.round((spent / waiver) * 100)) : 0
  return {
    feeHitsThisMonth,
    feeMonth,
    feeAmount: Number(card.annual_fee) || 0,
    waiver,
    spent,
    remaining,
    met,
    pct,
    periodLabel: period?.label || '',
  }
}

export function ensureCardSortOrder(cards) {
  const maxExisting = cards.reduce((m, c) => Math.max(m, c.sort_order ?? -1), -1)
  let next = maxExisting
  let changed = false
  const assigned = cards.map((c, i) => {
    if (c.sort_order == null) {
      changed = true
      next += 1
      return { ...c, sort_order: cards.some(x => x.sort_order != null) ? next : i }
    }
    return c
  })
  return { cards: assigned, changed }
}
