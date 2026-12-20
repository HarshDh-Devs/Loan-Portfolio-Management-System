// ── Payment state transitions ───────────────────────────────────────────────
//
// Pure functions: given the CURRENT saved item, return the field updates for an
// action. They are run inside the storage layer against the freshest data, so
// totals and history are never computed from a stale on-screen copy.

import { cycleValue, getUpcomingDueCycleKey, hasOpenedBillCycle, isCardWithoutBill, isNilSettled, monthKey, normalizeMonthKey } from './cardDue'

const num = (v) => Number(v) || 0
const paise = (value) => {
  const amount = Math.round(Number(value ?? 0) * 100)
  if (!Number.isSafeInteger(amount)) throw new Error('This item has an invalid payment amount')
  return amount
}

/**
 * Which billing cycle a card's bill belongs to after an edit.
 * An outstanding bill from a past cycle stays attached to that cycle, so an
 * overdue bill stays overdue when you correct its amount or the card details.
 * Otherwise the bill is attached to the next upcoming due date.
 */
export function billCycleFor(item, dueDay = item.due_date, today = new Date()) {
  const current = normalizeMonthKey(item.bill_cycle)
  const nextDueCycle = getUpcomingDueCycleKey(dueDay, today)
  if (isCardWithoutBill(item)) return nextDueCycle
  if (nextDueCycle && hasOpenedBillCycle(item)) return current
  if (!item.paid && current && item.due_date) {
    const upcoming = getUpcomingDueCycleKey(item.due_date, today)
    const difference = cycleValue(current) - cycleValue(upcoming)
    if (upcoming && (difference > 0 || (difference < 0 && num(item.bill_amount ?? item.amount) > 0))) return current
  }
  if (dueDay) return nextDueCycle
  return current || null
}

export function samePaymentState(current, shown) {
  return Boolean(current.paid) === Boolean(shown.paid) && current.payment_state_id === shown.payment_state_id
}

/** Open a fresh bill and leave the previous payment in the running total and history. */
export function startNextBillUpdates(item, type, today = new Date()) {
  if (!item.paid) return null

  const settledCycle = normalizeMonthKey(item.settled_cycle || item.bill_cycle)
  let billCycle = getUpcomingDueCycleKey(item.due_date, today)
  if (type !== 'card' && billCycle && /^\d{4}-(0[1-9]|1[0-2])$/.test(settledCycle || '')) {
    const [year, month] = settledCycle.split('-').map(Number)
    billCycle = monthKey(new Date(year, month, 1))
  }

  const updates = { paid: false, payment_state_id: crypto.randomUUID(), settle_undo: null, bill_cycle: billCycle }
  if (settledCycle) updates.settled_cycle = settledCycle
  if (type === 'card') {
    updates.bill_amount = 0
  } else if (!num(item.amount) && item.settle_undo?.prev?.amount != null) {
    updates.amount = item.settle_undo.prev.amount
  }
  return updates
}

/**
 * Mark paid (or undo it). `billOverride` is a bill typed on screen but not yet
 * saved; it is used as the bill being paid so the typed amount isn't lost.
 *
 * Marking paid stores `settle_undo` with exactly what changed, so undoing
 * restores the bill and removes the recorded payment instead of leaving a
 * phantom payment in the totals.
 *
 * A card bill of 0 or less (nil statement or credit balance) closes the cycle
 * as a nil bill: nothing is paid, so totals, payment history and "last paid"
 * stay as they were.
 */
export function toggleSettledUpdates(item, type, billOverride) {
  const isCard = type === 'card'
  const amountField = isCard ? 'bill_amount' : 'amount'

  if (!item.paid) {
    const paymentId = crypto.randomUUID()
    const hasOverride = billOverride !== undefined && billOverride !== null
    const billAmount = hasOverride ? billOverride : item[amountField]
    if (!isCard) {
      const totalBefore = item.total_paid ?? 0
      const amountPaid = paise(billAmount)
      const total = paise(totalBefore) + amountPaid
      if (!Number.isSafeInteger(total)) throw new Error('This item has an invalid payment total')
      const totalAfter = total / 100
      return {
        paid: true,
        payment_state_id: paymentId,
        settled_cycle: billCycleFor(item),
        total_paid: totalAfter,
        settle_undo: {
          amount: amountPaid / 100,
          total_before: totalBefore,
          total_after: totalAfter,
          prev: { settled_cycle: item.settled_cycle ?? null },
        },
      }
    }

    const bill = num(billAmount)
    const now = new Date().toISOString()

    const prevCycle = billCycleFor(item)

    if (bill <= 0) {
      return {
        paid: true,
        payment_state_id: paymentId,
        bill_amount: 0,
        settled_cycle: prevCycle || getUpcomingDueCycleKey(item.due_date),
        settle_undo: {
          nil: true,
          payment_id: null,
          amount: 0,
          prev: {
            bill_amount: bill,
            last_paid_amount: item.last_paid_amount ?? null,
            last_paid_at: item.last_paid_at ?? null,
            bill_cycle: prevCycle,
            settled_cycle: item.settled_cycle ?? null,
          },
        },
      }
    }

    const updates = {
      paid: true,
      payment_state_id: paymentId,
      total_paid: num(item.total_paid) + bill,
      last_paid_amount: bill,
      last_paid_at: now,
      bill_amount: 0,
      settled_cycle: prevCycle || getUpcomingDueCycleKey(item.due_date),
      settle_undo: {
        payment_id: bill > 0 ? paymentId : null,
        amount: bill,
        prev: {
          bill_amount: bill,
          last_paid_amount: item.last_paid_amount ?? null,
          last_paid_at: item.last_paid_at ?? null,
          bill_cycle: prevCycle,
          settled_cycle: item.settled_cycle ?? null,
        },
      },
    }

    if (bill > 0) {
      updates.payment_history = [...(item.payment_history || []), { id: paymentId, amount: bill, paid_at: now }]
    }
    return updates
  }

  // Undo a settlement.
  const undo = item.settle_undo
  if (!undo) {
    // Settled before undo tracking existed: nothing reliable to reverse.
    return { paid: false, payment_state_id: crypto.randomUUID() }
  }

  const updates = {
    paid: false,
    payment_state_id: crypto.randomUUID(),
    settle_undo: null,
    total_paid: Math.max(0, num(item.total_paid) - num(undo.amount)),
  }
  if (isCard) {
    updates.bill_amount = undo.prev?.bill_amount ?? 0
    updates.payment_history = (item.payment_history || []).filter(p => !undo.payment_id || p.id !== undo.payment_id)
    updates.last_paid_amount = undo.prev?.last_paid_amount ?? null
    updates.last_paid_at = undo.prev?.last_paid_at ?? null
    updates.bill_cycle = undo.prev?.bill_cycle ?? item.settled_cycle ?? item.bill_cycle ?? null
    updates.settled_cycle = undo.prev?.settled_cycle ?? null
  } else {
    updates.bill_cycle = item.settled_cycle ?? item.bill_cycle ?? null
    updates.settled_cycle = undo.prev?.settled_cycle ?? null
    updates.total_paid = undo.total_before != null && undo.total_after === item.total_paid
      ? undo.total_before
      : Math.max(0, paise(item.total_paid) - paise(undo.amount)) / 100
    if (!num(item.amount) && undo.prev?.amount != null) {
      // Older settlements cleared the amount and kept it only in the undo record.
      updates.amount = undo.prev.amount
    }
  }
  return updates
}

/**
 * Delete one payment from a card's history, keeping every related field
 * consistent. Deleting the active settlement also reopens its bill.
 */
export function removePaymentUpdates(card, payment) {
  const history = card.payment_history || []
  const matchesPayment = (record) => record.paid_at === payment.paid_at && Number(record.amount) === Number(payment.amount)
  const matchesIdentity = p => payment.id ? p.id === payment.id : matchesPayment(p)
  const index = history.findIndex(matchesIdentity)
  const isLastPaidRecord = Boolean(card.last_paid_at) && matchesPayment({
    paid_at: card.last_paid_at, amount: card.last_paid_amount,
  })

  // A missing ID means this may be a legacy last-paid record shown before backfill.
  if (index < 0 && (payment.id || !isLastPaidRecord || history.some(p => p.paid_at === payment.paid_at))) return null
  const removed = index >= 0 ? history[index] : payment
  if (!matchesPayment(removed) || history.some((p, i) => i !== index && matchesIdentity(p))) {
    throw new Error('This payment could not be uniquely identified. Refresh the dashboard and review its history')
  }

  const amount = Number(removed.amount)
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('This payment has an invalid saved amount')
  const undo = card.settle_undo
  // A nil bill was settled without a payment, so no older payment can reopen it.
  const settledByPayment = Boolean(card.paid) && !isNilSettled(card)
  if (settledByPayment && !undo?.payment_id && isLastPaidRecord && history.some((p, i) => i !== index && matchesPayment(p))) {
    throw new Error('The payment that settled this bill could not be uniquely identified')
  }
  const reopensBill = settledByPayment && (undo?.payment_id ? removed.id === undo.payment_id : isLastPaidRecord)
  if (reopensBill && Number(card.bill_amount ?? 0) !== 0) {
    throw new Error('This card already has a bill amount. Review the bill before deleting its payment')
  }

  const nextHistory = index >= 0 ? history.filter((_, i) => i !== index) : history
  const updates = {
    payment_history: nextHistory,
    total_paid: Math.max(0, num(card.total_paid) - amount),
  }

  if (reopensBill || isLastPaidRecord) {
    const previous = reopensBill && undo?.prev?.last_paid_at && undo.prev.last_paid_at !== removed.paid_at
      ? { paid_at: undo.prev.last_paid_at, amount: undo.prev.last_paid_amount }
      : null
    const latest = latestPayment(nextHistory, previous)
    updates.last_paid_amount = latest ? num(latest.amount) : null
    updates.last_paid_at = latest ? latest.paid_at : null
  }

  if (reopensBill) {
    return {
      ...updates,
      paid: false,
      payment_state_id: crypto.randomUUID(),
      settle_undo: null,
      bill_amount: amount,
      bill_cycle: undo?.prev?.bill_cycle ?? card.settled_cycle ?? card.bill_cycle ?? null,
      settled_cycle: undo?.prev?.settled_cycle ?? null,
    }
  }

  if (undo?.prev?.last_paid_at === removed.paid_at && Number(undo?.prev?.last_paid_amount) === amount) {
    // Undoing the current settlement must not bring a deleted older payment back.
    const previous = latestPayment(nextHistory.filter(p => undo.payment_id ? p.id !== undo.payment_id : p.paid_at !== card.last_paid_at))
    updates.settle_undo = {
      ...undo,
      prev: { ...undo.prev, last_paid_amount: previous?.amount ?? null, last_paid_at: previous?.paid_at ?? null },
    }
  }
  return updates
}

function latestPayment(history, previous = null) {
  return history.reduce(
    (latest, p) => (!latest || new Date(p.paid_at) >= new Date(latest.paid_at) ? p : latest),
    previous,
  )
}
