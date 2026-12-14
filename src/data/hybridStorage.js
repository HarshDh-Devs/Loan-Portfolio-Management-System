import { supabase } from '../lib/supabase'

const LOCAL_KEY = 'lpms_loans'
const REVISION_FIELD = '_portfolio_revision'
const REVISION_PATH = `data->0->>${REVISION_FIELD}`
const MAX_SAVE_ATTEMPTS = 5

function getLocalLoans({ strict = false } = {}) {
  try {
    const raw = localStorage.getItem(LOCAL_KEY)
    if (raw !== null) {
      const loans = JSON.parse(raw)
      if (!Array.isArray(loans)) throw new Error('Saved loan data is invalid')
      return loans
    }
    const examples = [
      {
        id: 'example-1',
        nickname: 'Example Loan 1',
        type: 'Personal',
        lender: 'HDFC Bank',
        accountNumber: '',
        principal: 500000,
        annualInterestRate: 10.5,
        tenureMonths: 48,
        emiAmount: 12834,
        disbursementDate: '2023-06-01',
        firstEmiDate: '2023-07-01',
        fees: { processingFee: 5000, processingFeeGST: 900, insuranceCharges: 0, otherCharges: [] },
        prepayment: { allowed: true, chargePercent: 2, chargeFlatAmount: 0, minimumAmount: 10000, lockInMonths: 0 },
        foreclosure: { allowed: true, chargePercent: 3, chargeFlatAmount: 0, lockInMonths: 0 },
        gstOnInterest: false, gstOnInterestRate: 18,
        createdAt: new Date().toISOString(), monthlySnapshots: [],
      },
      {
        id: 'example-2',
        nickname: 'Example Loan 2',
        type: 'Car',
        lender: 'Kotak Mahindra Bank',
        accountNumber: '',
        principal: 650000,
        annualInterestRate: 9.2,
        tenureMonths: 60,
        emiAmount: 13521,
        disbursementDate: '2022-09-01',
        firstEmiDate: '2022-10-01',
        fees: { processingFee: 3500, processingFeeGST: 630, insuranceCharges: 0, otherCharges: [] },
        prepayment: { allowed: true, chargePercent: 2.5, chargeFlatAmount: 0, minimumAmount: 5000, lockInMonths: 0 },
        foreclosure: { allowed: true, chargePercent: 4, chargeFlatAmount: 0, lockInMonths: 0 },
        gstOnInterest: false, gstOnInterestRate: 18,
        createdAt: new Date().toISOString(), monthlySnapshots: [],
      },
    ]
    saveLocalLoans(examples)
    return examples
  } catch (error) {
    if (strict) throw error
    return []
  }
}

function saveLocalLoans(loans) {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(loans))
}

async function getCloudLoanRow(session) {
  const { data, error } = await supabase
    .from('loans')
    .select('id, data')
    .eq('user_id', session.user.id)
    .order('created_at', { ascending: false })
    .limit(1)

  if (error) throw error
  return data?.[0] ?? null
}

async function mutateLoans(session, change) {
  if (!session) {
    const save = () => {
      const current = getLocalLoans({ strict: true })
      const { loans, result } = change(current)
      if (loans !== current) saveLocalLoans(loans)
      return result
    }
    const locks = globalThis.navigator?.locks
    return locks ? locks.request(LOCAL_KEY, save) : save()
  }

  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
    const row = await getCloudLoanRow(session)
    const current = row?.data ?? []
    if (!Array.isArray(current)) throw new Error('Saved loan data is invalid')
    const { loans, result } = change(current)
    if (loans === current) return result

    // Store a revision in the existing JSON array so every writer can detect a stale read.
    const data = loans.length
      ? [{ ...loans[0], [REVISION_FIELD]: crypto.randomUUID() }, ...loans.slice(1)]
      : []
    const table = supabase.from('loans')
    if (!row) {
      const { error } = await table.insert({ user_id: session.user.id, data })
      if (error?.code === '23505') continue
      if (error) throw error
      return result
    }

    const update = table.update({ data }).eq('id', row.id).eq('user_id', session.user.id)
    const revision = current[0]?.[REVISION_FIELD]
    const versioned = revision == null ? update.is(REVISION_PATH, null) : update.eq(REVISION_PATH, revision)
    const { data: saved, error } = await versioned.select('id')
    if (error) throw error
    if (saved?.length) return result
  }
  throw new Error('Loan data changed while saving. Please try again.')
}

export async function getLoans(session) {
  if (session) return (await getCloudLoanRow(session))?.data ?? []
  return getLocalLoans()
}

export async function addLoan(loan, session) {
  const toSave = {
    ...loan,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    monthlySnapshots: [],
  }
  return mutateLoans(session, (loans) => ({ loans: [...loans, toSave], result: toSave }))
}

export async function updateLoan(id, updates, session) {
  return mutateLoans(session, (loans) => {
    const current = loans.find(loan => loan.id === id)
    if (!current) return { loans }
    const next = { ...current, ...updates }
    return { loans: loans.map(loan => loan === current ? next : loan), result: next }
  })
}

export async function saveLoanPaymentStatus(session, shown, paid) {
  return mutateLoans(session, (loans) => {
    const current = loans.find(loan => loan.id === shown.id && loan.status !== 'closed')
    if (!current) return { loans, result: null }
    if (current.type === 'Credit Card' || current.dashboard_emi_paid !== shown.dashboard_emi_paid ||
        current.dashboard_emi_state_id !== shown.dashboard_emi_state_id) return { loans, result: current }
    if (current.dashboard_emi_paid === paid) return { loans, result: current }
    const next = { ...current, dashboard_emi_paid: paid, dashboard_emi_state_id: crypto.randomUUID() }
    return { loans: loans.map(loan => loan === current ? next : loan), result: next }
  })
}

export async function deleteLoan(id, session) {
  await mutateLoans(session, (loans) => ({
    loans: loans.some(loan => loan.id === id) ? loans.filter(loan => loan.id !== id) : loans,
  }))
}

/** Loans that are still running (closed loans excluded). */
export async function getActiveLoans(session) {
  const loans = await getLoans(session)
  return loans.filter(l => l.status !== 'closed')
}

/** Mark a loan closed. Keeps every field so it remains as history. */
export async function closeLoan(id, closure, session) {
  const saved = await updateLoan(id, {
    status: 'closed',
    closure: { ...closure, closed_at: new Date().toISOString() },
  }, session)
  if (!saved) throw new Error('This loan no longer exists')
  return saved
}

/** Undo a closure: the loan becomes active again. */
export async function reopenLoan(id, session) {
  const saved = await updateLoan(id, { status: 'active', closure: null }, session)
  if (!saved) throw new Error('This loan no longer exists')
  return saved
}

export async function getLoanById(id, session) {
  const loans = await getLoans(session)
  return loans.find(l => l.id === id) ?? null
}

export async function migrateLocalToCloud() {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return 0

  const localLoans = getLocalLoans()
  // Filter out example loans — never migrate those to cloud
  const realLocalLoans = localLoans.filter(l => l.id !== 'example-1' && l.id !== 'example-2')
  if (realLocalLoans.length === 0) return 0

  const count = await mutateLoans(session, (loans) => {
    const missing = realLocalLoans.filter(loan => !loans.some(saved => saved.id === loan.id))
    return { loans: missing.length ? [...loans, ...missing] : loans, result: missing.length }
  })
  localStorage.removeItem(LOCAL_KEY)
  return count
}

export const LOAN_TYPES = [
  'Personal', 'Home', 'Car', 'Two-Wheeler', 'Education', 'Gold',
  'Loan Against Property', 'Business', 'Consumer Durable', 'Credit Card', 'BNPL', 'Other',
]
