import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { getActiveLoans, saveLoanPaymentStatus } from '../data/hybridStorage'
import { getCurrentLoanState } from '../math/engine'
import {
  loadAllFinanceData, refreshFinanceData, onFinanceDataChanged, saveSettings, updateItemWith, mergeEditedFields,
  addCard, deleteCard, reorderCards, patchFinanceData,
  addSubscription, deleteSubscription,
  addExpense, deleteExpense
} from '../data/financeStorage'
import { billCycleFor, toggleSettledUpdates, removePaymentUpdates, samePaymentState, startNextBillUpdates } from '../utils/payments'
import { formatINR, formatDateTime } from '../utils/format'
import {
  CARD_STATUS,
  MONTH_NAMES,
  cardRowClass,
  compareUpcomingDue,
  daysBetween,
  dueDateInCycle,
  ensureCardSortOrder,
  formatDueCaption,
  getCardDueInfo,
  getFeeWaiverInfo,
  getUpcomingDueDate,
  isNilSettled,
  monthKey,
  payableBill,
  statementToDueDays,
} from '../utils/cardDue'
import { getCardBank, BANK_LIST } from '../utils/bankBrands'
import CustomTrackers from '../components/CustomTrackers'
import { PencilIcon, TrashIcon, ChevronDownIcon, ChevronRightIcon, GripIcon, iconButton } from '../components/icons'
import Navbar from '../components/Navbar'

const DASHBOARD_THEME_KEY = 'lpms_dashboard_dark'

function readDashboardDark() {
  try {
    return localStorage.getItem(DASHBOARD_THEME_KEY) === '1'
  } catch {
    return false
  }
}

const toPaise = (amount) => Math.round((Number(amount) || 0) * 100)
const formatSummaryAmount = (paise) => formatINR(paise / 100, paise % 100 ? 2 : 0)

const COLLECTION = { card: 'cards', subscription: 'subscriptions', expense: 'expenses' }

/**
 * Start-of-session upkeep, applied to the latest saved data. Idempotent:
 * running it twice (or on two devices) changes nothing the second time.
 *  - Backfill: a card's "last paid" record is added to its payment history.
 *  - Every card gets a sort order.
 * Returns true if anything changed.
 */
function applyMaintenance(d) {
  let changed = false

  d.cards = (d.cards || []).map(card => {
    if (card.last_paid_amount > 0 && card.last_paid_at) {
      const hist = card.payment_history || []
      if (!hist.some(p => p.paid_at === card.last_paid_at)) {
        changed = true
        return {
          ...card,
          payment_history: [
            ...hist,
            { id: crypto.randomUUID(), amount: Number(card.last_paid_amount), paid_at: card.last_paid_at },
          ],
        }
      }
    }
    return card
  })

  const ordered = ensureCardSortOrder(d.cards)
  d.cards = ordered.cards
  if (ordered.changed) changed = true

  return changed
}

export default function Dashboard({ session }) {
  const navigate = useNavigate()
  const [loading, setLoading] = useState(true)
  // Set when the saved data could not be read. The page then shows an error
  // with Retry instead of empty sections and ₹0 totals that look real.
  const [loadError, setLoadError] = useState(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const loadFailed = useRef(false)
  const [balance, setBalance] = useState(0)
  const [saveError, setSaveError] = useState(null)
  const [balanceAtOpen, setBalanceAtOpen] = useState(null)
  const [balanceInput, setBalanceInput] = useState('')

  const [cards, setCards] = useState([])
  const [subscriptions, setSubscriptions] = useState([])
  const [expenses, setExpenses] = useState([])
  const [trackers, setTrackers] = useState([])
  const [loans, setLoans] = useState([])
  const [legacyPaidLoanIds, setLegacyPaidLoanIds] = useState(() => new Set())
  const loanRefreshVersion = useRef(0)
  const [loanSort, setLoanSort] = useState('none')
  const [cardSort, setCardSort] = useState('none')
  const [subscriptionSort, setSubscriptionSort] = useState('none')
  const [expenseSort, setExpenseSort] = useState('none')
  const [activeCardId, setActiveCardId] = useState(null)
  const [editing, setEditing] = useState(null) // { type: 'card' | 'subscription' | 'expense', item }

  const [showModal, setShowModal] = useState(null) // 'card', 'subscription', 'emi', 'expense'

  // Credit Card Utilization aggregate
  const totalCreditLimit = cards.reduce((sum, c) => sum + (Number(c.credit_limit) || 0), 0)
  const creditCardBillsPaise = cards.reduce((sum, c) => sum + toPaise(payableBill(c)), 0)
  const totalCreditUsed = creditCardBillsPaise / 100
  const totalUtilization = totalCreditLimit > 0 ? Math.min(100, Math.round((totalCreditUsed / totalCreditLimit) * 100)) : null
  const [darkMode, setDarkMode] = useState(readDashboardDark)

  const toggleDarkMode = () => {
    setDarkMode(prev => {
      const next = !prev
      try {
        localStorage.setItem(DASHBOARD_THEME_KEY, next ? '1' : '0')
      } catch {
        /* ignore quota / private mode */
      }
      return next
    })
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  )

  // Replace everything on screen with a saved snapshot.
  const applySnapshot = (d) => {
    setCards(d.cards || [])
    setSubscriptions(d.subscriptions || [])
    setExpenses(d.expenses || [])
    setTrackers(d.custom_trackers || [])
    setBalance(d.settings?.available_balance || 0)
    setLegacyPaidLoanIds(new Set(d.settings?.paid_loan_ids || []))
  }

  const retryLoad = () => {
    setLoading(true)
    setLoadError(null)
    setLoadAttempt(n => n + 1)
  }

  useEffect(() => {
    let cancelled = false  // a newer load (sign-in, retry) replaces this one

    async function loadData() {
      try {
        const [loaded, l] = await Promise.all([
          loadAllFinanceData(session),
          getActiveLoans(session)
        ])

        // Data repairs run inside the storage layer against the
        // latest saved data, and are idempotent (safe if two devices open at once).
        // If saving a repair fails, show the repaired copy anyway: the data
        // itself loaded fine, and the repair is saved on a later load.
        let finData = loaded
        const repaired = structuredClone(loaded)
        if (applyMaintenance(repaired)) {
          try {
            finData = await patchFinanceData(session, (d) => { applyMaintenance(d) })
          } catch (err) {
            console.warn('Could not save data upkeep; it will be retried on the next load:', err)
            finData = repaired
          }
        }

        if (cancelled) return
        loadFailed.current = false
        applySnapshot(finData)
        setLoans(l)
      } catch (err) {
        if (cancelled) return
        console.error('Failed to load dashboard data:', err)
        loadFailed.current = true
        setLoadError(err?.message || 'Unknown error')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    loadData()
    return () => { cancelled = true }
  }, [session, loadAttempt])

  // Keep this tab in sync with changes saved from another tab or device.
  useEffect(() => {
    const unsubscribe = onFinanceDataChanged(applySnapshot)
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      // The first load failed: coming back to the tab retries it in full.
      if (loadFailed.current) {
        setLoading(true)
        setLoadError(null)
        setLoadAttempt(n => n + 1)
        return
      }
      refreshFinanceData(session).catch(err => console.warn('Refresh failed:', err))
      const version = ++loanRefreshVersion.current
      getActiveLoans(session).then(saved => {
        if (version === loanRefreshVersion.current) setLoans(saved)
      }).catch(err => console.warn('Loan refresh failed:', err))
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      loanRefreshVersion.current++
      unsubscribe()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [session])

  const isLoanPaid = (loan) => loan.dashboard_emi_paid ?? legacyPaidLoanIds.has(loan.id)

  // Credit card EMIs are already included in their card statements.
  const loanEmisPaise = loans
    .filter(loan => loan.type !== 'Credit Card' && !isLoanPaid(loan))
    .reduce((sum, loan) => sum + toPaise(loan.emiAmount), 0)
  const otherExpensesPaise = [...subscriptions, ...expenses]
    .filter(item => !item.paid)
    .reduce((sum, item) => sum + toPaise(item.amount), 0)
  const totalBillsPaise = creditCardBillsPaise + loanEmisPaise + otherExpensesPaise
  const balancePaise = toPaise(balance)
  const differencePaise = balancePaise - totalBillsPaise

  const sortedCards = useMemo(() => {
    return [...cards].sort((a, b) => {
      if (cardSort === 'none') return (a.sort_order ?? 0) - (b.sort_order ?? 0)
      if (cardSort === 'due') return compareUpcomingDue(a, b)
      if (cardSort === 'amount_high') return (b.bill_amount || 0) - (a.bill_amount || 0)
      if (cardSort === 'amount_low') return (a.bill_amount || 0) - (b.bill_amount || 0)
      return 0
    })
  }, [cards, cardSort])

  const canDragCards = cardSort === 'none'
  const activeCard = activeCardId ? cards.find(c => c.id === activeCardId) : null

  const handleCardDragStart = (event) => {
    setActiveCardId(event.active.id)
  }

  // Run a save. On failure: show the error and re-sync the screen with what is
  // actually saved (nothing is half-applied; see financeStorage `mutate`).
  const guardedSave = async (fn) => {
    setSaveError(null)
    try {
      return await fn()
    } catch (err) {
      console.error('Save failed:', err)
      setSaveError(err?.message || 'Network error')
      try {
        applySnapshot(await refreshFinanceData(session))
      } catch {
        // Offline: the screen already shows the last saved values.
      }
      return undefined
    }
  }

  // Change one item based on its LATEST saved value, then show the saved item.
  const saveItem = (type, id, fn) => guardedSave(async () => {
    const saved = await updateItemWith(session, COLLECTION[type], id, fn)
    const setList = { card: setCards, subscription: setSubscriptions, expense: setExpenses }[type]
    setList(prev => saved ? prev.map(x => (x.id === id ? saved : x)) : prev.filter(x => x.id !== id))
    return saved
  })

  const handleCardDragEnd = async (event) => {
    const { active, over } = event
    setActiveCardId(null)
    if (!over || active.id === over.id) return
    const ids = sortedCards.map(c => c.id)
    const oldIndex = ids.indexOf(active.id)
    const newIndex = ids.indexOf(over.id)
    if (oldIndex < 0 || newIndex < 0) return
    const reordered = arrayMove(sortedCards, oldIndex, newIndex).map((c, i) => ({ ...c, sort_order: i }))
    setCards(reordered)
    await guardedSave(() => reorderCards(session, reordered.map(c => c.id)))
  }

  const saveDetails = async (type, original, changes) => {
    if (!Object.keys(changes).length) return true

    const saved = await saveItem(type, original.id, (current) => {
      const updates = mergeEditedFields(current, original, changes)
      if (type === 'card' && 'due_date' in updates) updates.bill_cycle = billCycleFor(current, updates.due_date)
      return updates
    })
    if (saved === null) setSaveError('This item was removed while you were editing')
    return Boolean(saved)
  }

  // Saves only the fields changed in the edit form, against the latest saved
  // item; a field also changed elsewhere since the form opened is refused.
  const handleSaveEdit = async (changes) => {
    if (editing && await saveDetails(editing.type, editing.item, changes)) setEditing(null)
  }

  const handleSaveBalance = async () => {
    const newBalance = parseFloat(balanceInput) || 0
    await guardedSave(async () => {
      if (newBalance !== Number(balanceAtOpen)) {
        await saveSettings(session, current => mergeEditedFields(
          { available_balance: current.available_balance || 0 },
          { available_balance: balanceAtOpen },
          { available_balance: newBalance },
        ))
        setBalance(newBalance)
      }
      setBalanceAtOpen(null)
    })
  }

  // `billOverride`: a bill typed on screen but not yet saved, paid as-is.
  const savePaymentAction = (type, item, action, billOverride) =>
    saveItem(type, item.id, (current) => {
      if (!samePaymentState(current, item)) return null
      if (action === 'next') return startNextBillUpdates(current, type)
      if (action === 'undo' ? !current.paid || !current.settle_undo : current.paid) return null
      if (type === 'card' && action === 'mark' && toPaise(current.bill_amount) !== toPaise(item.bill_amount) &&
          (billOverride == null || toPaise(current.bill_amount) !== toPaise(billOverride))) {
        throw new Error('The card bill amount changed. Check the latest amount and try again.')
      }
      return toggleSettledUpdates(current, type, billOverride)
    })

  const setLoanPaid = (loan, paid) => guardedSave(async () => {
    const saved = await saveLoanPaymentStatus(session, loan, paid)
    loanRefreshVersion.current++
    setLoans(current => saved ? current.map(item => item.id === loan.id ? saved : item) : current.filter(item => item.id !== loan.id))
  })

  const handleDeletePayment = async (card, payment) => {
    const amount = Number(payment.amount).toLocaleString('en-IN')
    if (!window.confirm(`Delete this payment of ₹${amount}? If it settled the current bill, that bill will reopen.`)) return
    await saveItem('card', card.id, (current) => {
      if (!samePaymentState(current, card)) throw new Error('The card payment status changed. Review its latest history and try again')
      return removePaymentUpdates(current, payment)
    })
  }

  const handleDelete = async (type, id) => {
    if (!window.confirm('Delete this item?')) return
    await guardedSave(async () => {
      if (type === 'card') {
        await deleteCard(session, id)
        setCards(prev => prev.filter(c => c.id !== id))
      } else if (type === 'subscription') {
        await deleteSubscription(session, id)
        setSubscriptions(prev => prev.filter(s => s.id !== id))
      } else if (type === 'expense') {
        await deleteExpense(session, id)
        setExpenses(prev => prev.filter(e => e.id !== id))
      }
    })
  }

  const updateBillAmount = (card, val) =>
    saveItem('card', card.id, (current) => {
      if (current.paid || !samePaymentState(current, card)) return null
      const nextAmount = parseFloat(val) || 0
      if (toPaise(current.bill_amount) !== toPaise(card.bill_amount) && toPaise(current.bill_amount) !== toPaise(nextAmount)) {
        throw new Error('The card bill amount changed. Check the latest amount and try again.')
      }
      return {
        bill_amount: nextAmount,
        // Correcting an overdue bill keeps it in its original (overdue) cycle.
        bill_cycle: billCycleFor(current),
      }
    })

  const updateTotalPaid = (type, original, val, since) => {
    const changes = {}
    const total = parseFloat(val) || 0
    if (total !== Number(original.total_paid || 0)) changes.total_paid = total
    if (since !== (original.total_paid_since || '')) changes.total_paid_since = since || null
    return saveDetails(type, original, changes)
  }

  const updateDueDate = (type, original, val) => {
    const day = val === '' ? null : Number(val)
    if (day !== null && (!Number.isInteger(day) || day < 1 || day > 31)) {
      setSaveError('Enter a due day from 1 to 31')
      return false
    }
    const changes = day === (Number(original.due_date) || null) ? {} : { due_date: day }
    return saveDetails(type, original, changes)
  }

  const updateNotes = (type, original, val) =>
    saveDetails(type, original, val === (original.notes || '') ? {} : { notes: val })

  if (loading) {
    return (
      <div className={`dashboard-shell min-h-screen ${darkMode ? 'dashboard-shell--dark' : 'bg-gray-50'}`}>
        <Navbar session={session} activePage="Dashboard" darkMode={darkMode} onToggleDarkMode={toggleDarkMode} />
        <div className="flex items-center justify-center py-20">
          <div className="w-6 h-6 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className={`dashboard-shell min-h-screen ${darkMode ? 'dashboard-shell--dark' : 'bg-gray-50'}`}>
        <Navbar session={session} activePage="Dashboard" darkMode={darkMode} onToggleDarkMode={toggleDarkMode} />
        <div className="max-w-md mx-auto px-6 py-20">
          <div role="alert" className="bg-white border border-rose-200 rounded-xl p-6 text-center">
            <p className="text-base font-semibold text-gray-900">Couldn&apos;t load your dashboard</p>
            <p className="text-sm text-slate-600 mt-2">
              Your saved data is safe. Nothing was changed. This is usually a connection problem,
              so check your internet and try again.
            </p>
            <p className="text-xs text-slate-400 mt-3 break-words">Details: {loadError}</p>
            <button
              type="button"
              onClick={retryLoad}
              className="mt-5 h-9 px-4 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition-colors"
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={`dashboard-shell min-h-screen pb-20 ${darkMode ? 'dashboard-shell--dark' : 'bg-gray-50'}`}>
      <Navbar session={session} activePage="Dashboard" darkMode={darkMode} onToggleDarkMode={toggleDarkMode} />

      {saveError && (
        <div
          role="alert"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] w-[calc(100%-2rem)] max-w-md flex items-start gap-3 px-4 py-3 rounded-xl border border-rose-200 bg-rose-50 text-rose-700 shadow-lg"
        >
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold">Couldn&apos;t save your change</p>
            <p className="text-xs mt-0.5 break-words">
              {saveError}. Nothing was changed. The screen shows your last saved data, so you can try again.
            </p>
          </div>
          <button
            onClick={() => setSaveError(null)}
            className="shrink-0 w-6 h-6 inline-flex items-center justify-center rounded-md hover:bg-rose-100"
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      {/* Summary Bar */}
      <div className="max-w-[1400px] mx-auto px-6 py-8">
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">

          {/* Main: Available Balance */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Available Balance</p>
              <p className="text-[9px] invisible leading-none mt-1">(alignment)</p>
            </div>
            <div className="flex items-center gap-3 mt-1">
              <span className="text-xl font-semibold text-gray-900 leading-none">{formatSummaryAmount(balancePaise)}</span>
              <button
                onClick={() => {
                  setBalanceInput(balance.toString())
                  setBalanceAtOpen(balanceAtOpen === null ? balance : null)
                }}
                className="text-xs font-medium text-indigo-600 hover:text-indigo-700 leading-none"
              >
                Edit
              </button>
            </div>
            {balanceAtOpen !== null && (
              <div className="mt-3 flex gap-2">
                <input
                  type="number"
                  value={balanceInput}
                  onChange={(e) => setBalanceInput(e.target.value)}
                  className="w-full px-2 py-1 text-sm border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-indigo-500 bg-gray-50"
                  placeholder="Amount"
                  autoFocus
                />
                <button
                  onClick={handleSaveBalance}
                  className="px-3 py-1 bg-indigo-600 text-white text-xs font-medium rounded hover:bg-indigo-700 transition-all"
                >
                  Save
                </button>
              </div>
            )}
          </div>

          {/* Main: Total Bills */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Total Bills</p>
              <p className="text-[9px] invisible leading-none mt-1">(alignment)</p>
            </div>
            <span className="text-xl font-semibold text-gray-900 mt-1 leading-none">{formatSummaryAmount(totalBillsPaise)}</span>
          </div>

          {/* Main: Net Balance */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Net Balance</p>
              <p className="text-[9px] invisible leading-none mt-1">(alignment)</p>
            </div>
            <div className="flex items-baseline gap-2 mt-1">
              <span className={`text-xl font-semibold leading-none ${differencePaise >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                {formatSummaryAmount(Math.abs(differencePaise))}
              </span>
              <span className={`text-[10px] font-bold uppercase tracking-widest leading-none ${differencePaise >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                {differencePaise >= 0 ? 'Surplus' : 'Deficit'}
              </span>
            </div>
          </div>

          {/* Breakdown: Credit Cards */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Credit Card Bills</p>
              <p className="text-[9px] invisible leading-none mt-1">(alignment)</p>
            </div>
            <span className="text-xl font-semibold text-gray-900 mt-1 leading-none">{formatSummaryAmount(creditCardBillsPaise)}</span>
          </div>

          {/* Breakdown: Bank Loan EMIs */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Bank Loan EMIs</p>
              <p className="text-[9px] text-gray-400 lowercase leading-none mt-1">(Excluding CC EMIs)</p>
            </div>
            <span className="text-xl font-semibold text-gray-900 mt-1 leading-none">{formatSummaryAmount(loanEmisPaise)}</span>
          </div>

          {/* Breakdown: Subscriptions & Misc */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 min-h-[85px] flex flex-col justify-start">
            <div>
              <p className="text-xs text-gray-400 uppercase tracking-wide leading-none">Subs & Misc</p>
              <p className="text-[9px] invisible leading-none mt-1">(alignment)</p>
            </div>
            <span className="text-xl font-semibold text-gray-900 mt-1 leading-none">{formatSummaryAmount(otherExpensesPaise)}</span>
          </div>

        </div>

        {/* Credit Utilization Bar (only if any card has credit_limit set) */}
        {totalCreditLimit > 0 && (
          <div className="mt-4 bg-white rounded-xl border border-gray-200 p-4">
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-400 uppercase tracking-wide">Total Credit Utilization</p>
              <span className={`text-xs font-bold uppercase tracking-widest ${totalUtilization <= 30 ? 'text-emerald-600' : totalUtilization <= 70 ? 'text-amber-600' : 'text-rose-600'
                }`}>
                {totalUtilization}%
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${totalUtilization <= 30 ? 'bg-emerald-500' : totalUtilization <= 70 ? 'bg-amber-500' : 'bg-rose-500'
                  }`}
                style={{ width: `${totalUtilization}%` }}
              />
            </div>
            <p className="text-[11px] text-slate-500 mt-1.5">
              {formatINR(totalCreditUsed)} used of {formatINR(totalCreditLimit)} total limit across {cards.filter(c => c.credit_limit > 0).length} card{cards.filter(c => c.credit_limit > 0).length !== 1 ? 's' : ''}
            </p>
          </div>
        )}
      </div>

      <div className="max-w-6xl mx-auto px-6 py-10 space-y-12">

        {/* Credit Cards Section */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-xs font-medium text-gray-400 uppercase tracking-widest">Credit Cards</h2>
              {canDragCards && cards.length > 1 && (
                <p className="text-[10px] text-slate-400 mt-1">Drag the handle to save your own order</p>
              )}
            </div>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Sort By</span>
                <select
                  value={cardSort}
                  onChange={(e) => setCardSort(e.target.value)}
                  className="text-[10px] font-bold text-indigo-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 uppercase tracking-widest cursor-pointer outline-none hover:border-indigo-300 transition-all shadow-sm"
                >
                  <option value="due">Upcoming due</option>
                  <option value="none">Default (drag)</option>
                  <option value="amount_high">Bill Amount (High-Low)</option>
                  <option value="amount_low">Bill Amount (Low-High)</option>
                </select>
              </div>
              <button onClick={() => setShowModal('card')} className="text-sm font-bold text-indigo-600 hover:text-indigo-700">+ Add Card</button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4">
            {cards.length === 0 ? (
              <p className="text-base text-gray-400 py-6 text-center border border-dashed border-gray-200 rounded-lg">No credit cards added</p>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={[restrictToVerticalAxis]}
                onDragStart={handleCardDragStart}
                onDragEnd={handleCardDragEnd}
                onDragCancel={() => setActiveCardId(null)}
              >
                <SortableContext items={sortedCards.map(c => c.id)} strategy={verticalListSortingStrategy}>
                  {sortedCards.map(card => (
                    <SortableItemCard
                      key={card.id}
                      card={card}
                      disabled={!canDragCards}
                      onPaymentAction={(action, bill, shown = card) => savePaymentAction('card', shown, action, bill)}
                      onDelete={() => handleDelete('card', card.id)}
                      onUpdateBill={updateBillAmount}
                      onUpdateTotalPaid={(original, val, since) => updateTotalPaid('card', original, val, since)}
                      onUpdateNotes={(original, val) => updateNotes('card', original, val)}
                      onUpdateDueDate={(original, val) => updateDueDate('card', original, val)}
                      onEdit={() => setEditing({ type: 'card', item: card })}
                      onDeletePayment={handleDeletePayment}
                    />
                  ))}
                </SortableContext>
                <DragOverlay dropAnimation={{ duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' }}>
                  {activeCard ? (
                    <div className={`w-full shadow-2xl rounded-xl scale-[1.015] ring-1 ring-indigo-200 pointer-events-none ${darkMode ? 'dashboard-shell dashboard-shell--dark' : ''}`}>
                      <ItemCard
                        item={activeCard}
                        type="card"
                        isOverlay
                        onDelete={() => { }}
                        onUpdateBill={() => { }}
                        onUpdateTotalPaid={() => { }}
                        onUpdateNotes={() => { }}
                        onUpdateDueDate={() => { }}
                      />
                    </div>
                  ) : null}
                </DragOverlay>
              </DndContext>
            )}
          </div>
        </section>

        {/* EMIs & Loans Section */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xs font-medium text-gray-400 uppercase tracking-widest">EMIs & Loans</h2>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Sort By</span>
                <select
                  value={loanSort}
                  onChange={(e) => setLoanSort(e.target.value)}
                  className="text-[10px] font-bold text-indigo-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 uppercase tracking-widest cursor-pointer outline-none hover:border-indigo-300 transition-all shadow-sm"
                >
                  <option value="none">Default</option>
                  <option value="due">Upcoming due</option>
                  <option value="amount_high">Amount (High-Low)</option>
                  <option value="amount_low">Amount (Low-High)</option>
                  <option value="paid_most">Most Paid</option>
                  <option value="paid_least">Least Paid</option>
                </select>
              </div>
              <button
                onClick={() => navigate('/loans')}
                className="text-sm font-bold text-indigo-600 hover:text-indigo-700"
              >
                + Add Loan
              </button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3">
            {[...loans]
              .map(l => ({ ...l, state: getCurrentLoanState(l) }))
              .sort((a, b) => {
                if (loanSort === 'due') {
                  const timeA = a.state.nextEmiDate ? new Date(a.state.nextEmiDate).getTime() : Infinity
                  const timeB = b.state.nextEmiDate ? new Date(b.state.nextEmiDate).getTime() : Infinity
                  return timeA - timeB
                }
                if (loanSort === 'amount_high') {
                  return (b.emiAmount || 0) - (a.emiAmount || 0)
                }
                if (loanSort === 'amount_low') {
                  return (a.emiAmount || 0) - (b.emiAmount || 0)
                }
                if (loanSort === 'paid_most') {
                  return b.state.emisPaid - a.state.emisPaid
                }
                if (loanSort === 'paid_least') {
                  return a.state.emisPaid - b.state.emisPaid
                }
                return 0
              })
              .map(loan => {
                const state = loan.state
                const nextEmi = state.nextEmiDate ? new Date(state.nextEmiDate) : null
                const termPct = loan.tenureMonths ? Math.min(100, Math.round((state.emisPaid / loan.tenureMonths) * 100)) : 0
                const isCcEmi = loan.type === 'Credit Card'
                const isPaid = isLoanPaid(loan)
                return (
                  <div key={loan.id} className={`bg-white border border-gray-200 rounded-xl py-3 pl-4 pr-4 sm:pl-5 sm:pr-5 flex flex-wrap items-center gap-3 transition-all ${ROW_GRID}`}>
                    {/* Empty handle slot so loan columns line up with the card list */}
                    <span className="hidden lg:block" aria-hidden />

                    <div className="flex flex-col w-[200px] shrink-0 lg:w-auto lg:min-w-0">
                      <span className="text-sm font-semibold text-gray-900 truncate" title={loan.nickname}>{loan.nickname}</span>
                      <div className="flex items-center gap-1.5 mt-1">
                        {isCcEmi ? (
                          <span
                            className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-px rounded-full shrink-0"
                            title="Billed directly inside your credit card statement; not counted twice in total bills"
                          >
                            Billed in CC
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-slate-400">{loan.type ? `${loan.type} loan` : 'Loan'}</span>
                        )}
                      </div>
                    </div>

                    <Stat label="Next due" className="min-w-[170px] lg:min-w-0">
                      <DueValue
                        caption={nextEmi && !isNaN(nextEmi) ? formatDueCaption(nextEmi) : '—'}
                        tone={dueUrgencyTone(nextEmi && !isNaN(nextEmi) ? nextEmi : null)}
                      />
                    </Stat>

                    <Stat label="EMI" className="min-w-[110px] lg:min-w-0">
                      {(loan.emiAmount || 0) > 0 ? (
                        <span className="font-semibold text-gray-900 tabular-nums">{formatINR(Math.round(loan.emiAmount))}</span>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </Stat>

                    <Stat label="Term" className="min-w-[160px] lg:min-w-0 xl:col-span-2">
                      <span className="flex items-center gap-2.5">
                        <span className="h-1.5 flex-1 max-w-[180px] rounded-full bg-slate-100 overflow-hidden">
                          <span
                            className={`block h-full rounded-full ${termPct >= 100 ? 'bg-emerald-500' : 'bg-indigo-500'}`}
                            style={{ width: `${termPct}%` }}
                          />
                        </span>
                        <span className="text-xs font-semibold text-gray-700 tabular-nums whitespace-nowrap">
                          {state.emisPaid}/{loan.tenureMonths}
                        </span>
                      </span>
                    </Stat>

                    <div className="flex-1 lg:flex-none flex items-center gap-2 justify-end">
                      {!isCcEmi && (
                        <PaymentActions
                          paid={isPaid}
                          onToggle={() => setLoanPaid(loan, !isPaid)}
                        />
                      )}
                      <button
                        onClick={() => navigate('/loans')}
                        className="h-8 px-3 inline-flex items-center gap-1 text-xs font-semibold text-slate-500 hover:text-indigo-600 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap"
                      >
                        Manage
                        <ChevronRightIcon />
                      </button>
                    </div>
                  </div>
                )
              })}
            {loans.length === 0 && (
              <p className="text-base text-gray-400 py-6 text-center border border-dashed border-gray-200 rounded-lg">No active loans found</p>
            )}
          </div>
        </section>

        {/* Subscriptions Section */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xs font-medium text-gray-400 uppercase tracking-widest">Subscriptions</h2>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Sort By</span>
                <select
                  value={subscriptionSort}
                  onChange={(e) => setSubscriptionSort(e.target.value)}
                  className="text-[10px] font-bold text-indigo-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 uppercase tracking-widest cursor-pointer outline-none hover:border-indigo-300 transition-all shadow-sm"
                >
                  <option value="none">Default</option>
                  <option value="due">Upcoming due</option>
                  <option value="amount_high">Amount (High-Low)</option>
                  <option value="amount_low">Amount (Low-High)</option>
                </select>
              </div>
              <button onClick={() => setShowModal('subscription')} className="text-sm font-bold text-indigo-600 hover:text-indigo-700">+ Add Subscription</button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4">
            {subscriptions.length === 0 ? (
              <p className="text-base text-gray-400 py-6 text-center border border-dashed border-gray-200 rounded-lg">No subscriptions added</p>
            ) : [...subscriptions]
              .sort((a, b) => {
                if (subscriptionSort === 'due') return compareUpcomingDue(a, b)
                if (subscriptionSort === 'amount_high') return (b.amount || 0) - (a.amount || 0)
                if (subscriptionSort === 'amount_low') return (a.amount || 0) - (b.amount || 0)
                return 0
              })
              .map(sub => (
                <ItemCard
                  key={sub.id}
                  item={sub}
                  type="subscription"
                  onPaymentAction={(action) => savePaymentAction('subscription', sub, action)}
                  onDelete={() => handleDelete('subscription', sub.id)}
                  onUpdateTotalPaid={(original, val, since) => updateTotalPaid('subscription', original, val, since)}
                  onUpdateNotes={(original, val) => updateNotes('subscription', original, val)}
                  onUpdateDueDate={(original, val) => updateDueDate('subscription', original, val)}
                  onEdit={() => setEditing({ type: 'subscription', item: sub })}
                />
              ))}
          </div>
        </section>

        {/* Other Expenses Section */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xs font-medium text-gray-400 uppercase tracking-widest">Other Expenses</h2>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Sort By</span>
                <select
                  value={expenseSort}
                  onChange={(e) => setExpenseSort(e.target.value)}
                  className="text-[10px] font-bold text-indigo-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 uppercase tracking-widest cursor-pointer outline-none hover:border-indigo-300 transition-all shadow-sm"
                >
                  <option value="none">Default</option>
                  <option value="due">Upcoming due</option>
                  <option value="amount_high">Amount (High-Low)</option>
                  <option value="amount_low">Amount (Low-High)</option>
                </select>
              </div>
              <button onClick={() => setShowModal('expense')} className="text-sm font-bold text-indigo-600 hover:text-indigo-700">+ Add Expense</button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4">
            {expenses.length === 0 ? (
              <p className="text-base text-gray-400 py-6 text-center border border-dashed border-gray-200 rounded-lg">No expenses added</p>
            ) : [...expenses]
              .sort((a, b) => {
                if (expenseSort === 'due') return compareUpcomingDue(a, b)
                if (expenseSort === 'amount_high') return (b.amount || 0) - (a.amount || 0)
                if (expenseSort === 'amount_low') return (a.amount || 0) - (b.amount || 0)
                return 0
              })
              .map(exp => (
                <ItemCard
                  key={exp.id}
                  item={exp}
                  type="expense"
                  onPaymentAction={(action) => savePaymentAction('expense', exp, action)}
                  onDelete={() => handleDelete('expense', exp.id)}
                  onUpdateTotalPaid={(original, val, since) => updateTotalPaid('expense', original, val, since)}
                  onUpdateNotes={(original, val) => updateNotes('expense', original, val)}
                  onUpdateDueDate={(original, val) => updateDueDate('expense', original, val)}
                  onEdit={() => setEditing({ type: 'expense', item: exp })}
                />
              ))}
          </div>
        </section>

        {/* Custom Trackers Section */}
        <CustomTrackers
          session={session}
          trackers={trackers}
          onTrackersChange={setTrackers}
          darkMode={darkMode}
        />

      </div>

      {/* Add Modal */}
      {showModal && (
        <AddModal
          type={showModal}
          onClose={() => setShowModal(null)}
          onAdd={(data) => guardedSave(async () => {
            if (showModal === 'card') {
              const res = await addCard(session, data)
              setCards(prev => [...prev, res])
            } else if (showModal === 'subscription') {
              const res = await addSubscription(session, data)
              setSubscriptions(prev => [...prev, res])
            } else if (showModal === 'expense') {
              const res = await addExpense(session, data)
              setExpenses(prev => [...prev, res])
            }
            setShowModal(null)
          })}
        />
      )}
      {editing && (
        <AddModal
          key={editing.item.id}
          type={editing.type}
          editItem={editing.item}
          onClose={() => setEditing(null)}
          onAdd={handleSaveEdit}
        />
      )}
    </div>
  )
}

function getOrdinal(n) {
  if (!n) return ''
  const s = ["th", "st", "nd", "rd"]
  const v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

// ── Financial Year helpers (Indian FY: April 1 → March 31) ──────────────────

function getFYKey(date) {
  const month = date.getMonth() // 0-indexed, Jan=0
  const year = date.getFullYear()
  const fyStartYear = month >= 3 ? year : year - 1
  return `${fyStartYear}-${fyStartYear + 1}`
}

function getFYLabel(key) {
  const [start, end] = key.split('-')
  return `FY ${start.slice(-2)}-${end.slice(-2)}`
}

function getCurrentFYKey() {
  return getFYKey(new Date())
}

// ── Spending Trend Chart (SVG bar chart from payment_history) ─────────────────

function SpendingTrend({ payments }) {
  const monthData = useMemo(() => {
    if (!payments?.length) return []

    // Group payments by month, last 12 months
    const now = new Date()
    const months = []
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      const label = d.toLocaleDateString('en-IN', { month: 'short' })
      months.push({ key, label, total: 0 })
    }

    const monthMap = Object.fromEntries(months.map(m => [m.key, m]))
    for (const p of payments) {
      if (!p.paid_at) continue
      const d = new Date(p.paid_at)
      if (isNaN(d)) continue
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      if (monthMap[key]) monthMap[key].total += (p.amount || 0)
    }

    return months
  }, [payments])

  if (!payments?.length || monthData.length === 0) return null

  const maxVal = Math.max(...monthData.map(m => m.total), 1)
  const hasAnyData = monthData.some(m => m.total > 0)
  if (!hasAnyData) return null

  const barWidth = 20
  const gap = 6
  const chartHeight = 80
  const labelHeight = 18
  const svgWidth = monthData.length * (barWidth + gap)
  const svgHeight = chartHeight + labelHeight

  return (
    <div className="mt-4 pt-4 border-t border-slate-100">
      <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest mb-3">Spending Trend (Last 12 Months)</p>
      <div className="overflow-x-auto pb-1">
        <svg width={svgWidth} height={svgHeight} className="block">
          {monthData.map((m, i) => {
            const barH = m.total > 0 ? Math.max(3, (m.total / maxVal) * (chartHeight - 16)) : 0
            const x = i * (barWidth + gap)
            const y = chartHeight - barH
            return (
              <g key={m.key}>
                {/* Bar */}
                <rect
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barH}
                  rx={3}
                  className={m.total > 0 ? 'fill-indigo-400' : 'fill-slate-100'}
                />
                {/* Amount label above bar (only if > 0) */}
                {m.total > 0 && (
                  <text
                    x={x + barWidth / 2}
                    y={y - 3}
                    textAnchor="middle"
                    className="fill-slate-500"
                    style={{ fontSize: '8px', fontWeight: 600 }}
                  >
                    {m.total >= 1000 ? `${(m.total / 1000).toFixed(0)}k` : m.total}
                  </text>
                )}
                {/* Month label */}
                <text
                  x={x + barWidth / 2}
                  y={chartHeight + 12}
                  textAnchor="middle"
                  className="fill-slate-400"
                  style={{ fontSize: '8px', fontWeight: 600, textTransform: 'uppercase' }}
                >
                  {m.label}
                </text>
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

// ── Payment History Component ────────────────────────────────────────────────

function PaymentHistory({ payments, onDeletePayment }) {
  const [selectedFY, setSelectedFY] = useState(null)

  // Build FY → payments map
  const { fyMap, fyKeys } = useMemo(() => {
    const map = {}
    for (const p of (payments || [])) {
      if (!p.paid_at) continue
      const d = new Date(p.paid_at)
      if (isNaN(d)) continue
      const fy = getFYKey(d)
      if (!map[fy]) map[fy] = []
      map[fy].push(p)
    }
    const keys = Object.keys(map).sort().reverse() // newest FY first
    return { fyMap: map, fyKeys: keys }
  }, [payments])

  const activeFY = selectedFY && fyMap[selectedFY] ? selectedFY : (fyKeys[0] || getCurrentFYKey())
  const fyPayments = fyMap[activeFY] || []

  // Group payments within selected FY by month (newest month first)
  const monthGroups = useMemo(() => {
    const groups = {}
    for (const p of fyPayments) {
      const d = new Date(p.paid_at)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      const label = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
      if (!groups[key]) groups[key] = { label, payments: [] }
      groups[key].payments.push(p)
    }
    return Object.entries(groups)
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([, v]) => v)
  }, [fyPayments])

  const fyTotal = fyPayments.reduce((sum, p) => sum + (p.amount || 0), 0)

  if (!payments?.length) {
    return (
      <div className="mt-4 pt-4 border-t border-slate-100">
        <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest mb-2">Payment History</p>
        <p className="text-xs text-slate-400 italic">No payment history yet. Payments will appear here when you mark bills as paid.</p>
      </div>
    )
  }

  return (
    <div className="mt-4 pt-4 border-t border-slate-100">
      <div className="flex items-center justify-between mb-3">
        <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Payment History</p>
        {fyKeys.length > 0 && (
          <select
            value={activeFY}
            onChange={(e) => setSelectedFY(e.target.value)}
            className="text-[10px] font-bold text-indigo-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 uppercase tracking-widest cursor-pointer outline-none hover:border-indigo-300 transition-all shadow-sm"
          >
            {fyKeys.map(fy => (
              <option key={fy} value={fy}>{getFYLabel(fy)}</option>
            ))}
          </select>
        )}
      </div>

      <div className="space-y-3">
        {monthGroups.length === 0 ? (
          <p className="text-xs text-slate-400 italic">No payments in {getFYLabel(activeFY)}</p>
        ) : monthGroups.map((group) => (
          <div key={group.label}>
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wide mb-1.5">{group.label}</p>
            <div className="space-y-1 pl-3 border-l-2 border-slate-100">
              {group.payments
                .sort((a, b) => new Date(b.paid_at) - new Date(a.paid_at))
                .map((p, i) => (
                  <div key={i} className="flex items-center justify-between text-sm group/pay py-0.5">
                    <div className="flex items-center gap-3">
                      <span className="font-semibold text-slate-700">
                        <span className="text-slate-400 mr-0.5 font-sans font-normal">₹</span>
                        {(p.amount || 0).toLocaleString('en-IN')}
                      </span>
                      <span className="text-slate-400">—</span>
                      <span className="text-slate-500 text-xs">
                        {new Date(p.paid_at).toLocaleString('en-IN', {
                          day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true
                        })}
                      </span>
                    </div>
                    {onDeletePayment && (
                      <button
                        onClick={() => onDeletePayment(p)}
                        className="opacity-0 group-hover/pay:opacity-100 text-slate-400 hover:text-rose-600 transition-all text-xs px-1.5 py-0.5 rounded hover:bg-rose-50"
                        title="Delete this payment record"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                ))}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-3 pt-2 border-t border-slate-200 flex items-center justify-between">
        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
          {getFYLabel(activeFY)} Total
        </span>
        <span className="text-sm font-bold text-slate-700">
          <span className="text-slate-400 mr-0.5 font-sans font-normal">₹</span>
          {fyTotal.toLocaleString('en-IN')}
        </span>
      </div>
    </div>
  )
}

function SortableItemCard({ card, disabled, ...itemProps }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: card.id,
    disabled,
    animateLayoutChanges: ({ isSorting, wasDragging }) => isSorting || wasDragging,
  })
  const style = {
    transform: CSS.Transform.toString(transform),
    transition: isDragging
      ? undefined
      : (transition || 'transform 220ms cubic-bezier(0.2, 0, 0, 1)'),
    zIndex: isDragging ? 20 : undefined,
    position: 'relative',
  }
  return (
    <div ref={setNodeRef} style={style} className={isDragging ? 'opacity-40' : 'transition-shadow duration-200'}>
      <ItemCard
        item={card}
        type="card"
        dragHandle={disabled ? null : { attributes, listeners }}
        {...itemProps}
      />
    </div>
  )
}

// Shared column grid for card, subscription, expense and loan rows, so every
// list on the dashboard lines up. Below lg the rows fall back to wrapping flex.
//   lg (1024–1279px): handle | name | due | amount | utilization | actions
//                     (the waiver column is hidden at this width)
//   xl (1280px+):     handle | name | due | amount | waiver | utilization | actions
// Text columns may shrink (long text truncates, full text in a tooltip), so the
// row never runs past its edge. The actions column is fixed and fits the widest
// set of buttons (a typed card bill: Save + bill box + Mark paid + delete, 286px),
// so optional buttons never shift the other columns or get cut off.
const ROW_GRID =
  'lg:grid lg:gap-x-4 ' +
  'lg:grid-cols-[32px_minmax(120px,1.3fr)_minmax(140px,1.1fr)_minmax(90px,0.8fr)_minmax(84px,0.7fr)_300px] ' +
  'xl:grid-cols-[32px_minmax(150px,1.5fr)_minmax(156px,1.1fr)_minmax(100px,0.8fr)_minmax(120px,0.9fr)_minmax(100px,0.7fr)_308px]'

// "2026-09" → "Sep 2026"
function formatMonthKey(key) {
  const [y, m] = String(key).split('-').map(Number)
  if (!y || !m) return String(key)
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' })
}

// Stacked label-over-value cell used by every row column.
function Stat({ label, children, display = 'flex', className = '' }) {
  return (
    <div className={`${display} flex-col min-w-0 ${className}`}>
      <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider leading-4">{label}</span>
      <div className="mt-0.5 text-sm leading-5 min-w-0">{children}</div>
    </div>
  )
}

// Color for the relative part of a due date: red overdue, amber today, orange within 3 days.
function dueUrgencyTone(date, status) {
  if (status === 'settled' || status === 'nil_bill') return 'text-gray-400'
  if (status === 'overdue') return 'text-rose-600'
  if (!date) return 'text-gray-400'
  const days = daysBetween(new Date(), date)
  if (days < 0) return 'text-rose-600'
  if (days === 0) return 'text-amber-600'
  if (days <= 3) return 'text-orange-600'
  return 'text-gray-400'
}

// "7 Dec · in 28 days" → bold date + colored relative part.
function DueValue({ caption, tone }) {
  const [date, rel] = String(caption || '—').split(' · ')
  return (
    <span className="flex items-baseline gap-1.5 min-w-0 whitespace-nowrap">
      <span className={`shrink-0 font-semibold ${rel ? 'text-gray-900' : 'text-gray-400 font-normal'}`}>{date}</span>
      {rel && <span className={`truncate text-xs font-medium ${tone}`} title={rel}>{rel}</span>}
    </span>
  )
}

function PaymentActions({
  paid, onToggle, onMarkPaid, onStartNext, onUndo, itemName, canMarkPaid = true, canUndo = true,
  markLabel = 'Mark paid', markTitle, nil = false,
}) {
  const [saving, setSaving] = useState(false)
  const menuId = useId()
  const menu = useRef(null)
  const buttonClass = 'h-8 px-3 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 whitespace-nowrap transition-colors hover:border-indigo-500 hover:text-indigo-600 disabled:opacity-60'

  const run = async (action) => {
    setSaving(true)
    try {
      await action()
    } finally {
      setSaving(false)
    }
  }

  if (onToggle || !paid) {
    return (
      <button
        type="button"
        onClick={() => run(onToggle ?? onMarkPaid)}
        disabled={saving || !canMarkPaid}
        title={paid ? 'Mark EMI as unpaid' : markTitle}
        className={paid ? 'h-8 px-3.5 text-xs font-semibold rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 whitespace-nowrap disabled:opacity-60' : buttonClass}
      >
        {paid ? 'Settled ✓' : markLabel}
      </button>
    )
  }

  const positionMenu = (event) => {
    const anchor = event.currentTarget.getBoundingClientRect()
    const width = 160
    menu.current.style.left = `${Math.max(8, anchor.right - width)}px`
    menu.current.style.top = `${anchor.bottom + 48 <= window.innerHeight ? anchor.bottom + 4 : Math.max(8, anchor.top - 44)}px`
  }

  return (
    <div className="flex items-center gap-1.5">
      {nil ? (
        <span className="px-2 py-1 text-xs font-semibold rounded-full border border-emerald-200 bg-emerald-50 text-emerald-700 whitespace-nowrap">No bill ✓</span>
      ) : (
        <span className="px-2 py-1 text-xs font-semibold rounded-full border border-emerald-200 bg-emerald-50 text-emerald-700 whitespace-nowrap">Settled ✓</span>
      )}
      <button type="button" onClick={() => run(onStartNext)} disabled={saving} className={buttonClass}>
        Start next bill
      </button>
      <button
        type="button"
        aria-label={`Payment options for ${itemName}`}
        popoverTarget={menuId}
        onClick={positionMenu}
        disabled={saving}
        className={`${iconButton} text-lg hover:bg-slate-100 hover:text-slate-700 disabled:opacity-60`}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      <div id={menuId} popover="auto" ref={menu} className="fixed inset-auto m-0 w-40 rounded-lg border border-slate-200 bg-white p-1 shadow-lg">
        <button
          type="button"
          disabled={saving || !canUndo}
          title={canUndo ? undefined : 'Undo details are unavailable for this payment'}
          onClick={() => {
            menu.current.hidePopover()
            void run(onUndo)
          }}
          className="w-full rounded-md px-3 py-1.5 text-left text-sm text-slate-700 hover:bg-slate-100 disabled:opacity-60"
        >
          Undo payment
        </button>
      </div>
    </div>
  )
}

function ItemCard({ item, type, onPaymentAction, onDelete, onUpdateBill, onUpdateTotalPaid, onUpdateNotes, onUpdateDueDate, onEdit, onDeletePayment, dragHandle, isOverlay }) {
  const [showDetails, setShowDetails] = useState(false)
  const [editingTotalPaid, setEditingTotalPaid] = useState(null)
  const [editingNotes, setEditingNotes] = useState(null)
  const [editingDueDate, setEditingDueDate] = useState(null)
  const amount = type === 'card' ? item.bill_amount : item.amount
  const isPaid = item.paid
  const billInput = useRef(null)
  const focusNextBill = useRef(false)
  // A month closed with no bill shows a NO BILL tag instead of last month's payment.
  const showNoBill = type === 'card' && isNilSettled(item)
  const showLastPaid = type === 'card' && isPaid && !showNoBill && item.last_paid_at

  // Local state for the inputs to prevent typing lag
  const [billDraft, setBillDraft] = useState(null)
  const currentBillDraft = billDraft && samePaymentState(item, billDraft.original) ? billDraft : null
  const localAmount = currentBillDraft?.amount ?? (amount || '')
  const [localTotalPaid, setLocalTotalPaid] = useState(item.total_paid || 0)
  const [localSince, setLocalSince] = useState(item.total_paid_since || '')
  const [localNotes, setLocalNotes] = useState(item.notes || '')
  const [localDueDate, setLocalDueDate] = useState(item.due_date || '')
  const dueInfo = type === 'card' ? getCardDueInfo(item) : null
  const statusMeta = dueInfo && (!isPaid || isOverlay) ? CARD_STATUS[dueInfo.status] : null
  const feeInfo = type === 'card' ? getFeeWaiverInfo(item) : null
  const recurringDue = !isPaid && item.bill_cycle ? dueDateInCycle(item.due_date, item.bill_cycle) : null
  const upcomingDue = recurringDue || getUpcomingDueDate(item.due_date)
  const recurringDaysOverdue = recurringDue ? Math.max(0, daysBetween(recurringDue, new Date())) : 0

  // Credit limit utilization for this card
  const creditLimit = Number(item.credit_limit) || 0
  const creditUsed = type === 'card' ? payableBill(item) : 0
  const utilPct = creditLimit > 0 ? Math.min(100, Math.round((creditUsed / creditLimit) * 100)) : null

  // Statement date info
  const statementDay = type === 'card' ? (Number(item.statement_date) || 0) : 0
  const statementGapDays = type === 'card' ? statementToDueDays(item.statement_date, item.due_date) : null
  const bankMeta = type === 'card' ? getCardBank(item) : null
  const dueLabel = type === 'card'
    ? dueInfo.caption
    : (upcomingDue ? formatDueCaption(upcomingDue, recurringDaysOverdue) : (item.due_date ? getOrdinal(item.due_date) : '—'))

  // Seamlessly incorporate existing last_paid into payment history if not yet recorded
  const effectiveHistory = useMemo(() => {
    let hist = item.payment_history || []
    if (item.last_paid_amount > 0 && item.last_paid_at && !hist.some(p => p.paid_at === item.last_paid_at)) {
      hist = [...hist, { amount: Number(item.last_paid_amount), paid_at: item.last_paid_at }]
    }
    return hist
  }, [item.payment_history, item.last_paid_amount, item.last_paid_at])

  useEffect(() => {
    if (!isPaid && focusNextBill.current) {
      billInput.current?.focus()
      focusNextBill.current = false
    }
  }, [isPaid])

  const saveBill = async () => {
    if (!currentBillDraft) return
    const saved = await onUpdateBill(currentBillDraft.original, currentBillDraft.amount)
    if (saved) setBillDraft(draft => draft === currentBillDraft ? null : draft)
  }

  const saveDueDate = async () => {
    if (await onUpdateDueDate(editingDueDate, localDueDate)) setEditingDueDate(null)
  }

  const dueTone = type === 'card'
    ? dueUrgencyTone(dueInfo.date, dueInfo.status)
    : dueUrgencyTone(upcomingDue, isPaid ? 'settled' : null)
  const showFee = feeInfo && (feeInfo.waiver > 0 || feeInfo.feeHitsThisMonth)

  // Card bill box: left empty (no saved bill), 0, or a credit balance closes the month as a nil bill.
  const typedBill = String(localAmount).trim()
  const nilBill = type === 'card' && !isPaid &&
    (typedBill === '' ? !(Number(amount) > 0) : (parseFloat(typedBill) || 0) <= 0)
  // Empty cells keep columns aligned: `placeholder` for columns shown from lg,
  // `xlPlaceholder` for the waiver column, which only exists at xl.
  const placeholder = <span className="hidden lg:block" aria-hidden />
  const xlPlaceholder = <span className="hidden xl:block" aria-hidden />

  return (
    <div className={`bg-white border rounded-xl overflow-hidden transition-all relative ${type === 'card' ? cardRowClass(dueInfo.status) : 'border-gray-200'
      }`}>
      {type === 'card' && bankMeta && (
        <div className={`absolute left-0 top-0 bottom-0 w-1 ${bankMeta.barColor}`} />
      )}
      <div className={`py-3 pl-4 pr-4 sm:pl-5 sm:pr-5 flex flex-wrap items-center gap-3 ${ROW_GRID}`}>
        {/* 1. Drag handle (empty slot keeps columns aligned when sorting disables drag) */}
        {dragHandle || isOverlay ? (
          <button
            type="button"
            aria-label="Drag to reorder"
            className={`${iconButton} cursor-grab active:cursor-grabbing touch-none text-slate-300 hover:text-slate-500 hover:bg-slate-50`}
            {...(dragHandle?.attributes || {})}
            {...(dragHandle?.listeners || {})}
          >
            <GripIcon />
          </button>
        ) : placeholder}

        {/* 2. Name + badges */}
        <div className="flex flex-col w-[200px] shrink-0 lg:w-auto lg:min-w-0">
          <span className="text-sm font-semibold text-gray-900 truncate" title={item.nickname}>{item.nickname}</span>
          {type === 'card' && (bankMeta || statusMeta) && (
            <div className="flex items-center gap-1.5 mt-1 flex-wrap">
              {bankMeta && (
                <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-px rounded-full border ${bankMeta.badgeClass}`}>
                  {bankMeta.name}
                </span>
              )}
              {statusMeta && (
                <span className={`text-[10px] font-semibold px-2 py-px rounded-full border ${statusMeta.className}`}>
                  {statusMeta.label}
                </span>
              )}
            </div>
          )}
          {!isOverlay && (
            <button
              onClick={() => setShowDetails(!showDetails)}
              aria-expanded={showDetails}
              className="mt-1 w-fit inline-flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-indigo-500 transition-colors"
            >
              <ChevronDownIcon className={`w-3.5 h-3.5 transition-transform ${showDetails ? 'rotate-180' : ''}`} />
              {showDetails ? 'Hide details' : 'Details'}
            </button>
          )}
        </div>

        {/* 3. Due date */}
        <Stat label="Due" className="min-w-[170px] lg:min-w-0">
          {editingDueDate ? (
            <span className="inline-flex items-center gap-1.5">
              <input
                type="number"
                min="1" max="31"
                value={localDueDate}
                onChange={(e) => setLocalDueDate(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveDueDate()
                  if (e.key === 'Escape') setEditingDueDate(null)
                }}
                autoFocus
                className="w-14 h-7 px-1.5 text-sm tabular-nums border border-slate-200 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 bg-white text-center"
              />
              <button
                onClick={saveDueDate}
                className="w-6 h-6 inline-flex items-center justify-center rounded-md text-emerald-600 hover:bg-emerald-50"
                title="Save due day"
              >
                ✓
              </button>
              <button
                onClick={() => setEditingDueDate(null)}
                className="w-6 h-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:bg-slate-100"
                title="Cancel"
              >
                ✕
              </button>
            </span>
          ) : (
            <span className="flex items-center gap-1 min-w-0">
              <DueValue caption={dueLabel} tone={dueTone} />
              {!isOverlay && (
                <button
                  onClick={() => {
                    setLocalDueDate(item.due_date || '')
                    setEditingDueDate(item)
                  }}
                  title="Edit due day"
                  className="w-6 h-6 shrink-0 inline-flex items-center justify-center rounded-md text-slate-300 hover:text-indigo-500 hover:bg-slate-100 transition-colors"
                >
                  <PencilIcon className="w-3.5 h-3.5" />
                </button>
              )}
            </span>
          )}
        </Stat>

        {/* 4. Amount (or last payment once settled) */}
        <Stat label={showLastPaid ? 'Last paid' : 'Amount'} className="min-w-[110px] lg:min-w-0">
          {showNoBill ? (
            <span className="inline-block w-fit text-[10px] font-bold uppercase tracking-wider px-2 py-px rounded-full border border-emerald-200 bg-emerald-50 text-emerald-700 whitespace-nowrap">
              No bill
            </span>
          ) : showLastPaid ? (
            <>
              <span className="font-semibold text-gray-900 tabular-nums">{formatINR(item.last_paid_amount || 0)}</span>
              <span className="block text-[11px] text-slate-500 truncate" title={formatDateTime(item.last_paid_at)}>
                {formatDateTime(item.last_paid_at)}
              </span>
            </>
          ) : (amount || 0) > 0 ? (
            <span className="font-semibold text-gray-900 tabular-nums">{formatINR(amount, amount % 1 ? 2 : 0)}</span>
          ) : (
            <span className="text-gray-400">—</span>
          )}
        </Stat>

        {/* 5. Fee waiver progress (xl+) */}
        {showFee ? (
          <Stat label={feeInfo.feeHitsThisMonth ? 'Annual fee' : 'Waiver'} display="hidden xl:flex">
            {feeInfo.feeHitsThisMonth ? (
              <span className="text-xs font-semibold text-amber-700">{formatINR(feeInfo.feeAmount)} this month</span>
            ) : (
              <span className={`text-xs font-semibold ${feeInfo.met ? 'text-emerald-600' : 'text-slate-600'}`}>
                {feeInfo.met ? 'Target met ✓' : `${formatINR(feeInfo.remaining)} left`}
              </span>
            )}
          </Stat>
        ) : xlPlaceholder}

        {/* 6. Credit utilisation */}
        {type === 'card' && utilPct !== null ? (
          <Stat label="Utilization" display="hidden lg:flex" className="min-w-[100px] lg:min-w-0">
            <span className="flex items-center gap-2">
              <span className="h-1.5 flex-1 rounded-full bg-slate-100 overflow-hidden min-w-[48px]">
                <span
                  className={`block h-full rounded-full ${utilPct <= 30 ? 'bg-emerald-500' : utilPct <= 70 ? 'bg-amber-500' : 'bg-rose-500'}`}
                  style={{ width: `${utilPct}%` }}
                />
              </span>
              <span className={`text-xs font-semibold tabular-nums ${utilPct <= 30 ? 'text-emerald-600' : utilPct <= 70 ? 'text-amber-600' : 'text-rose-600'}`}>
                {utilPct}%
              </span>
            </span>
          </Stat>
        ) : placeholder}

        {/* 7. Actions (fixed-width column so optional buttons never shift other columns) */}
        {!isOverlay ? (
          <div className="flex-1 lg:flex-none flex items-center gap-2 justify-end">
            {type === 'card' && !isPaid && (
              <>
                {localAmount.toString() !== (amount || '').toString() && (
                  <button
                    onClick={saveBill}
                    className="h-8 px-2 text-xs font-semibold text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                  >
                    Save
                  </button>
                )}
                <input
                  type="number"
                  ref={billInput}
                  value={localAmount}
                  onChange={(e) => setBillDraft({ original: currentBillDraft?.original ?? item, amount: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') void saveBill() }}
                  placeholder="Set bill"
                  aria-label="Bill amount"
                  className="w-28 h-8 px-3 text-sm tabular-nums border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 bg-slate-50/30 transition-all placeholder:text-slate-400"
                />
              </>
            )}

            <PaymentActions
              paid={isPaid}
              itemName={item.nickname}
              canMarkPaid={type !== 'card' || typedBill !== '' || !(Number(amount) > 0)}
              markLabel={nilBill ? 'No bill' : 'Mark paid'}
              markTitle={nilBill ? 'Close this month with no bill to pay' : undefined}
              nil={type === 'card' && isNilSettled(item)}
              canUndo={Boolean(item.settle_undo)}
              onMarkPaid={async () => {
                // Use a card bill typed on screen even if it hasn't been saved yet.
                const typed = String(localAmount).trim()
                const pending = type === 'card' && !isPaid && typed !== '' && typed !== String(amount || '')
                  ? (parseFloat(typed) || 0)
                  : undefined
                const shown = pending === undefined ? undefined : currentBillDraft?.original
                const saved = await onPaymentAction('mark', pending, shown)
                if (saved?.paid) setBillDraft(null)
              }}
              onUndo={() => onPaymentAction('undo')}
              onStartNext={async () => {
                if (type === 'card') focusNextBill.current = true
                const saved = await onPaymentAction('next')
                if (!saved || saved.paid) focusNextBill.current = false
              }}
            />

            <button
              onClick={onDelete}
              className={`${iconButton} hover:text-rose-600 hover:bg-rose-50`}
              title="Delete"
            >
              <TrashIcon />
            </button>
          </div>
        ) : placeholder}
      </div>

      {showDetails && (
        <div className="bg-slate-50/50 border-t border-slate-100 px-8 py-4">
          <div className="flex items-center justify-between mb-3">
            <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Details</p>
            {onEdit && (
              <button
                onClick={onEdit}
                className="text-[10px] font-bold text-indigo-600 hover:text-indigo-700 uppercase tracking-widest"
              >
                {EDIT_LABEL[type]}
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-3">
            {type === 'card' && (
              <div className="space-y-0.5">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Full Card Name</p>
                <p className="text-sm font-semibold text-slate-700">{item.card_name || '—'}</p>
              </div>
            )}

            {type === 'card' && bankMeta && (
              <div className="space-y-0.5">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Bank / Issuer</p>
                <p className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full inline-block ${bankMeta.borderLeft.replace('border-l-', 'bg-')}`} />
                  {bankMeta.fullName}
                </p>
              </div>
            )}

            {type === 'card' && (
              <div className="space-y-0.5">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Statement Date</p>
                <p className="text-sm font-semibold text-slate-700">
                  {statementDay > 0 ? `${getOrdinal(statementDay)} of every month` : '—'}
                </p>
                {statementGapDays !== null && (
                  <p className="text-[10px] text-slate-400">
                    Statement → Due: ~{statementGapDays} {statementGapDays === 1 ? 'day' : 'days'} gap
                  </p>
                )}
              </div>
            )}

            {type === 'card' && creditLimit > 0 && (
              <div className="space-y-1 col-span-2">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Credit Limit & Utilization</p>
                <p className="text-sm font-semibold text-slate-700">
                  {formatINR(creditUsed)} / {formatINR(creditLimit)}
                  <span className={`ml-2 text-xs font-bold ${utilPct <= 30 ? 'text-emerald-600' : utilPct <= 70 ? 'text-amber-600' : 'text-rose-600'}`}>
                    {utilPct}% used
                  </span>
                </p>
                <div className="h-1.5 rounded-full bg-slate-200 overflow-hidden">
                  <div
                    className={`h-full rounded-full ${utilPct <= 30 ? 'bg-emerald-500' : utilPct <= 70 ? 'bg-amber-500' : 'bg-rose-500'}`}
                    style={{ width: `${utilPct}%` }}
                  />
                </div>
                <p className="text-[10px] text-slate-400">
                  {utilPct <= 30 ? 'Healthy utilization — good for credit score' : utilPct <= 70 ? 'Moderate utilization' : 'High utilization — may impact credit score'}
                </p>
              </div>
            )}

            {type === 'card' && item.last_paid_at && (
              <div className="space-y-0.5">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Last paid</p>
                <p className="text-sm font-semibold text-slate-700">{formatINR(item.last_paid_amount || 0)}</p>
                <p className="text-[11px] text-slate-500">{formatDateTime(item.last_paid_at)}</p>
              </div>
            )}

            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Total Paid</p>
                <button
                  onClick={() => {
                    setLocalTotalPaid(item.total_paid || 0)
                    setLocalSince(item.total_paid_since || '')
                    setEditingTotalPaid(editingTotalPaid ? null : item)
                  }}
                  className="text-[9px] font-bold text-indigo-500 hover:text-indigo-600 uppercase tracking-widest"
                >
                  {editingTotalPaid ? 'Cancel' : 'Edit'}
                </button>
              </div>
              {editingTotalPaid ? (
                <div className="flex flex-wrap items-end gap-2 mt-1">
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-slate-400">Amount</span>
                    <input
                      type="number"
                      value={localTotalPaid}
                      onChange={(e) => setLocalTotalPaid(e.target.value)}
                      className="w-28 h-8 px-2 text-sm tabular-nums border border-slate-200 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 bg-white"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-slate-400">Counting since</span>
                    <input
                      type="month"
                      value={localSince}
                      max={monthKey(new Date())}
                      onChange={(e) => setLocalSince(e.target.value)}
                      className="w-40 h-8 px-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 bg-white"
                    />
                  </label>
                  <button
                    onClick={async () => {
                      if (await onUpdateTotalPaid(editingTotalPaid, localTotalPaid, localSince)) setEditingTotalPaid(null)
                    }}
                    className="h-8 px-3 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-md"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <>
                  <p className="text-sm font-semibold text-slate-700 tabular-nums">{formatINR(item.total_paid || 0)}</p>
                  <p className="text-[11px] text-slate-500">
                    {item.total_paid_since
                      ? `since ${formatMonthKey(item.total_paid_since)}`
                      : 'Start month not set'}
                  </p>
                </>
              )}
            </div>

            {type === 'card' && (
              <>
                <div className="space-y-0.5">
                  <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Annual Fee</p>
                  <p className="text-sm font-semibold text-slate-700">
                    {item.annual_fee_type === 'LTF'
                      ? <span className="text-emerald-600">LTF</span>
                      : `${formatINR(item.annual_fee)} in ${item.fee_month || '—'}`
                    }
                  </p>
                  {feeInfo?.feeHitsThisMonth && (
                    <p className="text-[11px] font-medium text-amber-700">Fee hits this statement cycle</p>
                  )}
                </div>
                {feeInfo && feeInfo.waiver > 0 && (
                  <div className="space-y-1 col-span-2">
                    <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Waiver progress</p>
                    <p className="text-sm font-semibold text-slate-700">
                      {formatINR(feeInfo.spent)} / {formatINR(feeInfo.waiver)}
                      {feeInfo.met
                        ? <span className="ml-2 text-emerald-600 text-xs">Target met</span>
                        : <span className="ml-2 text-slate-500 text-xs">{formatINR(feeInfo.remaining)} left</span>}
                    </p>
                    <div className="h-1.5 rounded-full bg-slate-200 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${feeInfo.met ? 'bg-emerald-500' : 'bg-indigo-500'}`}
                        style={{ width: `${feeInfo.pct}%` }}
                      />
                    </div>
                    <p className="text-[10px] text-slate-400">
                      {feeInfo.periodLabel
                        ? `Tracking period: ${feeInfo.periodLabel} (resets on anniversary)`
                        : 'Set a fee month to track anniversary-year spend automatically'}
                    </p>
                  </div>
                )}
              </>
            )}

            <div className="space-y-0.5 col-span-2">
              <div className="flex items-center gap-2">
                <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Notes</p>
                <button
                  onClick={() => {
                    setLocalNotes(item.notes || '')
                    setEditingNotes(editingNotes ? null : item)
                  }}
                  className="text-[9px] font-bold text-indigo-500 hover:text-indigo-600 uppercase tracking-widest"
                >
                  {editingNotes ? 'Cancel' : (item.notes ? 'Edit' : '+ Add Note')}
                </button>
              </div>
              {editingNotes ? (
                <div className="flex flex-col gap-2 mt-1">
                  <textarea
                    value={localNotes}
                    onChange={(e) => setLocalNotes(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 bg-white"
                    rows="2"
                    placeholder="Enter note..."
                  />
                  <button
                    onClick={async () => {
                      if (await onUpdateNotes(editingNotes, localNotes)) setEditingNotes(null)
                    }}
                    className="self-end px-3 py-1 bg-indigo-600 text-white text-[10px] font-bold rounded-lg hover:bg-indigo-700 uppercase tracking-widest transition-all"
                  >
                    Save
                  </button>
                </div>
              ) : (
                item.notes ? (
                  <p className="text-sm text-slate-600 italic">"{item.notes}"</p>
                ) : (
                  <p className="text-xs text-slate-400 italic">No notes added</p>
                )
              )}
            </div>
          </div>

          {type === 'card' && (
            <SpendingTrend payments={effectiveHistory} />
          )}

          {type === 'card' && (
            <PaymentHistory
              payments={effectiveHistory}
              onDeletePayment={(p) => onDeletePayment?.(item, p)}
            />
          )}
        </div>
      )}
    </div>
  )
}

function cardFormData(card) {
  const feeType = card.annual_fee_type || 'LTF'
  return {
    nickname: card.nickname || '',
    due_date: parseInt(card.due_date, 10) || null,
    notes: card.notes || '',
    card_name: card.card_name || '',
    annual_fee_type: feeType,
    annual_fee: feeType === 'paid' && card.annual_fee != null && card.annual_fee !== '' ? parseFloat(card.annual_fee) : null,
    fee_month: feeType === 'paid' ? (card.fee_month || '') : null,
    waiver_amount: feeType === 'paid' && card.waiver_amount != null && card.waiver_amount !== '' ? parseFloat(card.waiver_amount) : null,
    credit_limit: parseFloat(card.credit_limit) || null,
    statement_date: parseInt(card.statement_date, 10) || null,
    bank: card.bank || null,
  }
}

const EDIT_LABEL = { card: 'Edit card', subscription: 'Edit subscription', expense: 'Edit expense' }

const roundToPaise = (n) => Math.round(n * 100) / 100

// Saved shape of a subscription / expense form, used both to save and to
// work out which fields an edit actually changed.
function itemFormData(item) {
  return {
    nickname: item.nickname || '',
    due_date: parseInt(item.due_date, 10) || null,
    notes: item.notes || '',
    amount: roundToPaise(parseFloat(item.amount) || 0),
  }
}

const isBlank = (value) => String(value ?? '').trim() === ''
const isDayOfMonth = (value) => {
  if (isBlank(value)) return true
  const day = Number(value)
  return Number.isInteger(day) && day >= 1 && day <= 31
}
const isNonNegativeAmount = (value) => {
  if (isBlank(value)) return true
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0
}

/** Returns a message for the first invalid field, or null when the form can be saved. */
function validateItemForm(type, form) {
  if (isBlank(form.nickname)) return 'Enter a nickname'
  if (type !== 'card' && !isNonNegativeAmount(form.amount)) return 'Amount must be a number, 0 or more'
  if (!isDayOfMonth(form.dueDate)) return 'Due date must be a day of the month, from 1 to 31'
  if (type === 'card') {
    if (!isDayOfMonth(form.statementDate)) return 'Statement date must be a day of the month, from 1 to 31'
    if (!isNonNegativeAmount(form.creditLimit)) return 'Credit limit must be a number, 0 or more'
    if (form.feeType === 'paid' && !isNonNegativeAmount(form.annualFee)) return 'Fee amount must be a number, 0 or more'
    if (form.feeType === 'paid' && !isNonNegativeAmount(form.waiverAmount)) return 'Waiver amount must be a number, 0 or more'
  }
  return null
}

function AddModal({ type, editItem, onClose, onAdd }) {
  const isEdit = Boolean(editItem)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState(null)
  const [nickname, setNickname] = useState(editItem?.nickname || '')
  const [cardName, setCardName] = useState(editItem?.card_name || '')
  const [amount, setAmount] = useState(editItem?.amount ?? '')
  const [dueDate, setDueDate] = useState(editItem?.due_date || '')
  const [feeType, setFeeType] = useState(editItem?.annual_fee_type || 'LTF')
  const [annualFee, setAnnualFee] = useState(editItem?.annual_fee ?? '')
  const [feeMonth, setFeeMonth] = useState(editItem?.fee_month || '')
  const [waiverAmount, setWaiverAmount] = useState(editItem?.waiver_amount ?? '')
  const [notes, setNotes] = useState(editItem?.notes || '')
  const [creditLimit, setCreditLimit] = useState(editItem?.credit_limit ?? '')
  const [statementDate, setStatementDate] = useState(editItem?.statement_date || '')
  const [bank, setBank] = useState(editItem?.bank || '')

  const titles = {
    card: isEdit ? 'Edit Credit Card' : 'Add Credit Card',
    subscription: isEdit ? 'Edit Subscription' : 'Add Subscription',
    expense: isEdit ? 'Edit Expense' : 'Add Expense',
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (saving) return
    const problem = validateItemForm(type, {
      nickname, amount, dueDate, statementDate, creditLimit, feeType, annualFee, waiverAmount,
    })
    setFormError(problem)
    if (problem) return

    const formData = type === 'card' ? cardFormData : itemFormData
    const data = formData({
      nickname: nickname.trim(), notes, due_date: dueDate, amount, card_name: cardName, annual_fee_type: feeType,
      annual_fee: annualFee, fee_month: feeMonth, waiver_amount: waiverAmount,
      credit_limit: creditLimit, statement_date: statementDate, bank,
    })

    setSaving(true)
    try {
      if (isEdit) {
        // Send only what changed, so an untouched field can never overwrite a newer saved value.
        const initial = formData(editItem)
        await onAdd(Object.fromEntries(Object.entries(data).filter(([field, value]) => !Object.is(value, initial[field]))))
      } else {
        await onAdd({ ...data, paid: false, ...(type === 'card' ? { bill_amount: 0 } : {}) })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
          <h3 className="text-sm font-bold text-gray-900 uppercase tracking-widest">{titles[type]}</h3>
          <button onClick={onClose} disabled={saving} className="text-gray-400 hover:text-gray-600">✕</button>
        </div>
        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          <div className="space-y-1">
            <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Nickname</label>
            <input
              autoFocus
              type="text"
              value={nickname}
              onChange={e => setNickname(e.target.value)}
              className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
              placeholder="e.g. Netflix, Rent, HDFC Card"
            />
          </div>

          {type === 'card' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Card Name</label>
              <input
                type="text"
                value={cardName}
                onChange={e => setCardName(e.target.value)}
                className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                placeholder="e.g. HDFC Millennia"
              />
            </div>
          )}

          {type === 'card' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Bank / Issuer</label>
              <select
                value={bank}
                onChange={e => setBank(e.target.value)}
                className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm bg-white"
              >
                <option value="">Auto-detect from card name</option>
                {BANK_LIST.map(b => (
                  <option key={b.id} value={b.id}>{b.fullName} ({b.name})</option>
                ))}
              </select>
            </div>
          )}

          {type !== 'card' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Amount (₹)</label>
              <input
                type="number"
                value={amount}
                min="0"
                step="any"
                onChange={e => setAmount(e.target.value)}
                className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                placeholder="0.00"
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Due Date (Day of Month)</label>
            <input
              type="number"
              min="1" max="31"
              value={dueDate}
              onChange={e => setDueDate(e.target.value)}
              className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
              placeholder="e.g. 15"
            />
          </div>

          {type === 'card' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Statement Date (Day of Month)</label>
              <input
                type="number"
                min="1" max="31"
                value={statementDate}
                onChange={e => setStatementDate(e.target.value)}
                className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                placeholder="e.g. 1"
              />
              <p className="text-[10px] text-slate-400">Day when your monthly statement is generated</p>
            </div>
          )}

          {type === 'card' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Credit Limit (₹)</label>
              <input
                type="number"
                value={creditLimit}
                min="0"
                step="any"
                onChange={e => setCreditLimit(e.target.value)}
                className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                placeholder="e.g. 200000"
              />
            </div>
          )}

          {type === 'card' && (
            <>
              <div className="space-y-1">
                <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Annual Fee</label>
                <select
                  value={feeType}
                  onChange={e => setFeeType(e.target.value)}
                  className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                >
                  <option value="LTF">LTF (Lifetime Free)</option>
                  <option value="paid">Annual Fee Applicable</option>
                </select>
              </div>

              {feeType === 'paid' && (
                <div className="space-y-4 pt-2 border-t border-gray-100">
                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Fee Amount (₹)</label>
                    <input
                      type="number"
                      value={annualFee}
                      min="0"
                      step="any"
                      onChange={e => setAnnualFee(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                      placeholder="e.g. 999"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Fee Charged Month</label>
                    <select
                      value={feeMonth}
                      onChange={e => setFeeMonth(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
                    >
                      <option value="">Select Month</option>
                      {MONTH_NAMES.map(m => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Waiver Amount Required (₹)</label>
                    <input
                      type="number"
                      value={waiverAmount}
                      min="0"
                      step="any"
                      onChange={e => setWaiverAmount(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 text-sm"
                      placeholder="e.g. 100000"
                    />
                  </div>
                </div>
              )}
            </>
          )}

          <div className="space-y-1">
            <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Notes (Optional)</label>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              className="w-full px-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
              placeholder="Add a reminder or detail..."
              rows="2"
            />
          </div>

          {formError && (
            <p role="alert" className="text-xs font-medium text-rose-600">{formError}</p>
          )}

          <button
            type="submit"
            disabled={saving}
            className="w-full bg-indigo-600 text-white font-bold py-3 rounded-lg hover:bg-indigo-700 transition-colors mt-6 text-xs uppercase tracking-widest disabled:opacity-50"
          >
            {saving ? 'Saving…' : isEdit ? 'Save changes' : `Add ${type}`}
          </button>
        </form>
      </div>
    </div>
  )
}
