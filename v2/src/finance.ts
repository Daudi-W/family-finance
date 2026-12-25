import type {
  Account,
  Budget,
  Category,
  FinanceTransaction,
  RecurringRule,
} from './types.ts'

export const todayIso = () => {
  const now = new Date()
  const offset = now.getTimezoneOffset() * 60_000
  return new Date(now.getTime() - offset).toISOString().slice(0, 10)
}

export const monthKey = (date: string) => date.slice(0, 7)

export const currencyFractionDigits = (currency: string) => ['TWD', 'JPY', 'KRW'].includes(currency.toUpperCase()) ? 0 : 2
export const currencyScale = (currency: string) => 10 ** currencyFractionDigits(currency)
export const fromMinor = (value: number, currency: string) => value / currencyScale(currency)
export const toMinor = (value: string | number, currency: string) => Math.round(Number(String(value).replaceAll(',', '')) * currencyScale(currency))

export const money = (value: number, currency = 'TWD') =>
  new Intl.NumberFormat('zh-TW', {
    style: 'currency',
    currency,
    maximumFractionDigits: currencyFractionDigits(currency),
  }).format(fromMinor(value, currency))

export function activeTransactions(transactions: FinanceTransaction[]) {
  return transactions.filter((transaction) => !transaction.voidedAt)
}

export function calculateBalances(accounts: Account[], transactions: FinanceTransaction[]) {
  const balances = Object.fromEntries(accounts.map((account) => [account.id, account.openingBalanceMinor])) as Record<string, number>
  for (const transaction of activeTransactions(transactions)) {
    for (const move of transaction.accountMoves) {
      if (balances[move.accountId] !== undefined) balances[move.accountId] += move.deltaMinor
    }
  }
  return balances
}

export function accountPeriodSummary(account: Account, transactions: FinanceTransaction[], from: string, to: string) {
  const related = activeTransactions(transactions).filter((transaction) => transaction.occurredOn >= from && transaction.occurredOn <= to && transaction.accountMoves.some((move) => move.accountId === account.id))
  const income = related.flatMap((transaction) => transaction.reportLines.filter((line) => line.direction === 'income')).reduce((sum, line) => sum + line.amountMinor, 0)
  const expense = related.flatMap((transaction) => transaction.reportLines.filter((line) => line.direction === 'expense')).reduce((sum, line) => sum + line.amountMinor, 0)
  const rawNetTransfer = related.filter((transaction) => transaction.kind === 'transfer').flatMap((transaction) => transaction.accountMoves.filter((move) => move.accountId === account.id)).reduce((sum, move) => sum + move.deltaMinor, 0)
  // `|| 0` 是為了避免負零，信用卡沒有轉帳時會顯示成 -$0
  return { income, expense, netTransfer: (account.type === 'credit_card' ? -1 : 1) * rawNetTransfer || 0 }
}

/**
 * 轉帳實際要入帳到轉入帳戶的金額。
 * 同幣別一定等於轉出金額——畫面上根本沒有「轉入金額」欄位可以改，
 * 若沿用編輯前殘留的舊值，改金額就會產生「轉出 150、轉入 431」這種對不起來的資料。
 */
export function transferToAmountMinor(fromCurrency: string, toCurrency: string, fromAmountMinor: number, enteredToAmountMinor = 0) {
  if (fromCurrency.toUpperCase() === toCurrency.toUpperCase()) return fromAmountMinor
  return enteredToAmountMinor || fromAmountMinor
}

export function accountTransferDisplayAmount(account: Account, transaction: FinanceTransaction) {
  const movement = transaction.accountMoves.find((move) => move.accountId === account.id)?.deltaMinor ?? 0
  return (account.type === 'credit_card' ? -1 : 1) * movement
}

export type AccountPeriod = 'year' | 'all'

export const accountPeriodLabels: Record<AccountPeriod, string> = { year: '近 1 年', all: '全部' }

// 摘要三欄是「期間流量」不是存量，標籤要帶期間才不會被當成當月數字
export function accountFlowPeriodLabel(period: AccountPeriod, hasCustomDates: boolean) {
  if (hasCustomDates) return '自訂期間'
  return period === 'all' ? '全部期間' : accountPeriodLabels[period]
}

export function accountPeriodRange(period: AccountPeriod, asOf = todayIso()) {
  if (period === 'all') return { from: '0001-01-01', to: asOf }
  const monthStart = new Date(`${asOf.slice(0, 7)}-01T00:00:00Z`)
  monthStart.setUTCMonth(monthStart.getUTCMonth() - 11)
  return { from: monthStart.toISOString().slice(0, 10), to: asOf }
}

export function accountEffectiveRange(period: AccountPeriod, customFrom = '', customTo = '', asOf = todayIso()) {
  if (customFrom || customTo) return { from: customFrom || '0001-01-01', to: customTo || asOf }
  return accountPeriodRange(period, asOf)
}

export function calculateNetWorth(accounts: Account[], balances: Record<string, number>) {
  let assets = 0
  let liabilities = 0
  for (const account of accounts.filter((item) => !item.archivedAt && item.includeInNetWorth)) {
    const twd = Math.round(fromMinor(balances[account.id] ?? 0, account.currency) * (account.currency === 'TWD' ? 1 : account.referenceRateToTwd ?? 0))
    // 信用卡餘額為正＝還沒繳的欠款；為負＝預先存進去的錢，那是資產不是負債，不能直接丟掉
    if (account.type === 'credit_card') { if (twd >= 0) liabilities += twd; else assets += -twd }
    else assets += twd
  }
  return { assets, liabilities, netWorth: assets - liabilities }
}

export function reportForRange(transactions: FinanceTransaction[], from: string, to: string) {
  let income = 0
  let expense = 0
  const byCategory: Record<string, number> = {}
  for (const transaction of activeTransactions(transactions)) {
    if (transaction.occurredOn < from || transaction.occurredOn > to) continue
    for (const line of transaction.reportLines) {
      if (line.direction === 'income') income += line.amountTwdMinor
      else expense += line.amountTwdMinor
      byCategory[line.categoryId] = (byCategory[line.categoryId] ?? 0) + (line.direction === 'income' ? line.amountTwdMinor : -line.amountTwdMinor)
    }
  }
  return { income, expense, balance: income - expense, byCategory }
}

export function reportForMonth(transactions: FinanceTransaction[], month: string) {
  return reportForRange(transactions, `${month}-01`, `${month}-31`)
}

export function categoryExpensesForMonth(transactions: FinanceTransaction[], month: string) {
  const result: Record<string, number> = {}
  for (const transaction of activeTransactions(transactions)) {
    if (monthKey(transaction.occurredOn) !== month) continue
    for (const line of transaction.reportLines) {
      if (line.direction !== 'expense' || !line.countsTowardBudget) continue
      result[line.categoryId] = (result[line.categoryId] ?? 0) + line.amountTwdMinor
    }
  }
  return result
}

export function monthlyBudgetRows(
  budgets: Budget[],
  categories: Category[],
  transactions: FinanceTransaction[],
  month: string,
) {
  const year = Number(month.slice(0, 4))
  const spent = categoryExpensesForMonth(transactions, month)
  return budgets
    .filter((budget) => !budget.archivedAt && (!budget.year || budget.year === year))
    .map((budget) => {
      const category = categories.find((item) => item.id === budget.categoryId)
      const monthlyAmount = budget.cycle === 'monthly' ? budget.amountMinor : Math.round(budget.amountMinor / 12)
      const annualAmount = budget.cycle === 'annual' ? budget.amountMinor : budget.amountMinor * 12
      return {
        budget,
        category,
        monthlyAmount,
        annualAmount,
        spent: spent[budget.categoryId] ?? 0,
      }
    })
}

export function settlementsByAdvance(transactions: FinanceTransaction[]) {
  const totals: Record<string, number> = {}
  for (const transaction of activeTransactions(transactions)) {
    if (!transaction.settlement) continue
    const id = transaction.settlement.advanceTransactionId
    totals[id] = (totals[id] ?? 0) + transaction.settlement.amountMinor
  }
  return totals
}

/**
 * 每筆代墊的結清狀態。收還款只掃一次（每日明細每列都要查，不能每筆代墊各掃全帳本）。
 * settledOn：最後一筆收還款的日期；舊版只寫在份額上的結清沒有日期，回退為 undefined。
 */
export function advanceRows(transactions: FinanceTransaction[]) {
  const active = activeTransactions(transactions)
  const settledByPerson = new Map<string, number>()
  const lastSettledOn = new Map<string, string>()
  for (const transaction of active) {
    const settlement = transaction.settlement
    if (!settlement) continue
    const key = `${settlement.advanceTransactionId}\u0000${settlement.personId}`
    settledByPerson.set(key, (settledByPerson.get(key) ?? 0) + settlement.amountMinor)
    const previous = lastSettledOn.get(settlement.advanceTransactionId)
    if (!previous || transaction.occurredOn > previous) lastSettledOn.set(settlement.advanceTransactionId, transaction.occurredOn)
  }
  return active
    .filter((transaction) => transaction.kind === 'advance' && transaction.advance)
    .map((transaction) => {
      const people = transaction.advance?.people ?? []
      const original = people.reduce((sum, person) => sum + person.expectedMinor, 0)
      const remaining = people.reduce((sum, person) => {
        const settled = Math.max(person.settledMinor ?? 0, settledByPerson.get(`${transaction.id}\u0000${person.personId}`) ?? 0)
        return sum + Math.max(0, person.expectedMinor - settled)
      }, 0)
      return { transaction, original, remaining, settled: original - remaining, settledOn: lastSettledOn.get(transaction.id) }
    })
}

export function advancePeopleRows(advance: FinanceTransaction, transactions: FinanceTransaction[]) {
  if (!advance.advance) return []
  return advance.advance.people.map((person) => {
    const settledByTransactions = activeTransactions(transactions)
      .filter((transaction) => transaction.settlement?.advanceTransactionId === advance.id && transaction.settlement.personId === person.personId)
      .reduce((sum, transaction) => sum + (transaction.settlement?.amountMinor ?? 0), 0)
    const settled = Math.max(person.settledMinor ?? 0, settledByTransactions)
    return { ...person, settledMinor: settled, remainingMinor: Math.max(0, person.expectedMinor - settled) }
  })
}

// 日期一律用 UTC 午夜計算：本地午夜再 toISOString() 在台北會變成前一天，定期項目每期往前漂一天
const addUtcDays = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

export function pendingRecurring(rules: RecurringRule[], today = todayIso()) {
  return rules.filter((rule) => !rule.archivedAt && rule.nextScheduledOn <= addUtcDays(today, rule.previewDays))
}

export function addRecurringPeriod(date: string, frequency: RecurringRule['frequency']) {
  if (frequency === 'weekly') return addUtcDays(date, 7)
  const [year, month, day] = date.split('-').map(Number)
  const targetYear = frequency === 'yearly' ? year + 1 : year + (month === 12 ? 1 : 0)
  const targetMonth = frequency === 'yearly' ? month : month % 12 + 1
  // 1/31 的下一期是 2 月底，不是溢位到 3/2
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate()
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`
}

export type CardStatementPeriod = {
  /** 結帳日，也是這期在 statementChecks 裡的 key */
  closingDate: string
  from: string
  paymentDate: string
  /** 上一期的起日：被標成「算到下一期」的交易，落在上一期才會算進這期 */
  previousFrom: string
}

// 結帳日設 31 的卡，小月就在月底結帳，跟銀行的做法一致
const dayInMonth = (year: number, month: number, day: number) => {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(Math.max(day, 1), lastDay)).padStart(2, '0')}`
}

export function cardStatementPeriod(closingDate: string, closingDay: number, paymentDay: number): CardStatementPeriod {
  const [year, month] = closingDate.split('-').map(Number)
  const previousClosing = dayInMonth(month === 1 ? year - 1 : year, month === 1 ? 12 : month - 1, closingDay)
  const olderClosing = dayInMonth(month <= 2 ? year - 1 : year, month <= 2 ? month + 10 : month - 2, closingDay)
  // 繳款日比結帳日早（例如 12 日結帳、3 日繳款），代表是下個月繳
  const paymentDate = paymentDay > closingDay
    ? dayInMonth(year, month, paymentDay)
    : dayInMonth(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1, paymentDay)
  return { closingDate, from: addUtcDays(previousClosing, 1), paymentDate, previousFrom: addUtcDays(olderClosing, 1) }
}

/** 從最早一筆紀錄所在的那期，排到還沒結帳的本期；新的在前。 */
export function cardStatementPeriods(closingDay: number, paymentDay: number, earliestDate: string, today = todayIso()) {
  const periods: CardStatementPeriod[] = []
  let [year, month] = earliestDate.split('-').map(Number)
  if (earliestDate > dayInMonth(year, month, closingDay)) { month += 1; if (month === 13) { month = 1; year += 1 } }
  while (true) {
    const closingDate = dayInMonth(year, month, closingDay)
    periods.push(cardStatementPeriod(closingDate, closingDay, paymentDay))
    if (closingDate >= today) break
    month += 1
    if (month === 13) { month = 1; year += 1 }
  }
  return periods.reverse()
}

/**
 * 一期帳單的帳上數字，內部表示「正數＝欠款」：
 * - charges：本期新增款項（消費減退款，含帳務調整、從這張卡轉出的代墊／借出），對應帳單的「本期新增款項」
 * - payments：本期繳款（轉帳進這張卡）
 * 標在 account.statementDeferred 的交易，銀行入帳晚、帳單算到下一期，這裡也跟著往後算一期。
 * - closingBalance：結帳日當天的帳上欠款，對應帳單的「本期應繳總額」
 */
export function cardStatementSummary(account: Account, transactions: FinanceTransaction[], period: CardStatementPeriod) {
  let charges = 0
  let payments = 0
  let closingBalance = account.openingDate <= period.closingDate ? account.openingBalanceMinor : 0
  const related: FinanceTransaction[] = []
  for (const transaction of activeTransactions(transactions)) {
    const moves = transaction.accountMoves.filter((move) => move.accountId === account.id)
    if (!moves.length) continue
    const deferred = account.statementDeferred?.[transaction.id] === true
    if (deferred ? transaction.occurredOn >= period.from : transaction.occurredOn > period.closingDate) continue
    const delta = moves.reduce((sum, move) => sum + move.deltaMinor, 0)
    closingBalance += delta
    if (transaction.occurredOn < (deferred ? period.previousFrom : period.from)) continue
    related.push(transaction)
    // 轉進卡片才是繳款；從卡片轉出（代墊、借出、領現）在帳單上是一筆消費
    if (transaction.kind === 'transfer' && delta < 0) payments -= delta
    else charges += delta
  }
  return { charges, payments, closingBalance, transactions: related }
}

/** 網購、部分店家可能隔一週以上才入帳，結帳日前這幾天（含結帳日）的消費都可能被銀行算到下一期 */
export const CARD_STATEMENT_TAIL_DAYS = 10

/** 結帳日前幾天的交易可能被銀行算到下一期：列出這期最後幾天的、以及從上期移進來的，讓使用者照帳單切換。 */
export function cardStatementBoundary(account: Account, transactions: FinanceTransaction[], period: CardStatementPeriod, days = CARD_STATEMENT_TAIL_DAYS) {
  const tailFrom = addUtcDays(period.closingDate, 1 - days)
  return activeTransactions(transactions).flatMap((transaction) => {
    if (!transaction.accountMoves.some((move) => move.accountId === account.id)) return []
    const deferred = account.statementDeferred?.[transaction.id] === true
    if (transaction.occurredOn >= tailFrom && transaction.occurredOn <= period.closingDate) return [{ transaction, deferred, movedIn: false }]
    if (deferred && transaction.occurredOn >= period.previousFrom && transaction.occurredOn < period.from) return [{ transaction, deferred, movedIn: true }]
    return []
  }).sort((a, b) => b.transaction.occurredOn.localeCompare(a.transaction.occurredOn))
}

const cardDelta = (account: Account, transaction: FinanceTransaction) => transaction.accountMoves.filter((move) => move.accountId === account.id).reduce((sum, move) => sum + move.deltaMinor, 0)

// 筆數少（十天內通常不到 15 筆）就直接列舉子集合；有好幾組時取筆數最少、最靠近結帳日的
const SUBSET_SEARCH_LIMIT = 15
function exactSubset<T>(items: T[], amountOf: (item: T) => number, target: number) {
  const pool = items.slice(0, SUBSET_SEARCH_LIMIT)
  let best = 0
  let bestCount = Infinity
  for (let mask = 1; mask < 1 << pool.length; mask += 1) {
    let sum = 0
    let count = 0
    for (let index = 0; index < pool.length; index += 1) {
      if (mask & (1 << index)) { sum += amountOf(pool[index]); count += 1 }
    }
    if (sum === target && count < bestCount) { best = mask; bestCount = count }
  }
  return best ? pool.filter((_, index) => best & (1 << index)) : []
}

export type CardStatementSuggestion = {
  /** current：這期最後幾天的被銀行算到下一期；previous：上一期最後幾天的被銀行算到這期 */
  source: 'current' | 'previous'
  transactions: FinanceTransaction[]
}

/**
 * 帳上和帳單的本期新增款項有差額時，找結帳日前幾天、還沒改算下期的消費，看哪幾筆加起來剛好等於差額。
 * 帳上比較多→這期的可能被算到下一期；帳單比較多→上一期的可能被算到這期。都要「改算下期」。
 */
export function cardStatementSuggestion(account: Account, transactions: FinanceTransaction[], period: CardStatementPeriod, statementMinor: number, closingDay: number, paymentDay: number): CardStatementSuggestion | null {
  const difference = cardStatementSummary(account, transactions, period).charges - statementMinor
  if (!difference) return null
  const source = difference > 0 ? 'current' : 'previous'
  const target = source === 'current' ? period : cardStatementPeriod(addUtcDays(period.from, -1), closingDay, paymentDay)
  const candidates = cardStatementBoundary(account, transactions, target)
    .filter(({ transaction, deferred, movedIn }) => !deferred && !movedIn && !(transaction.kind === 'transfer' && cardDelta(account, transaction) < 0))
    .map(({ transaction }) => transaction)
  const found = exactSubset(candidates, (transaction) => cardDelta(account, transaction), Math.abs(difference))
  return found.length ? { source, transactions: found } : null
}

export type CardStatementStatus = 'open' | 'unchecked' | 'matched' | 'mismatch'

export function cardStatementStatus(period: CardStatementPeriod, charges: number, statementMinor: number | null | undefined, today = todayIso()): CardStatementStatus {
  if (period.closingDate >= today) return 'open'
  if (statementMinor === null || statementMinor === undefined) return 'unchecked'
  return statementMinor === charges ? 'matched' : 'mismatch'
}

export type CardRewardCapSummary = {
  spent: number
  cap: number
  remaining: number
  ratio: number
  periodLabel: string
  hasClosingDay: boolean
  status: 'ok' | 'warn' | 'over'
}

/** 計算信用卡本期回饋加碼消費進度；有結帳日依帳單週期，未設則依本月。 */
export function cardRewardCapSummary(account: Account, transactions: FinanceTransaction[], today = todayIso()): CardRewardCapSummary | null {
  const cap = account.creditCard?.rewardCapMinor
  if (account.type !== 'credit_card' || !cap || cap <= 0) return null
  const closingDay = account.creditCard?.closingDay
  let period: CardStatementPeriod
  if (closingDay && closingDay >= 1 && closingDay <= 31) {
    const periods = cardStatementPeriods(closingDay, account.creditCard?.paymentDay || closingDay, today, today)
    period = periods[0]
  } else {
    const [year, month] = today.split('-').map(Number)
    const from = `${year}-${String(month).padStart(2, '0')}-01`
    const closingDate = dayInMonth(year, month, 31)
    const prevYear = month === 1 ? year - 1 : year
    const prevMonth = month === 1 ? 12 : month - 1
    period = { from, closingDate, paymentDate: closingDate, previousFrom: `${prevYear}-${String(prevMonth).padStart(2, '0')}-01` }
  }
  const { charges } = cardStatementSummary(account, transactions, period)
  const spent = Math.max(0, charges)
  const remaining = Math.max(0, cap - spent)
  const ratio = Math.min(1, spent / cap)
  const fmt = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`
  const status: 'ok' | 'warn' | 'over' = spent >= cap ? 'over' : ratio >= 0.75 ? 'warn' : 'ok'
  return { spent, cap, remaining, ratio, periodLabel: `${fmt(period.from)}–${fmt(period.closingDate)}`, hasClosingDay: Boolean(closingDay), status }
}

export function monthRange(period: '本月' | '近三個月' | '今年', now = todayIso()) {
  const [year, month] = now.split('-').map(Number)
  if (period === '本月') return { from: `${year}-${String(month).padStart(2, '0')}-01`, to: `${year}-${String(month).padStart(2, '0')}-31` }
  if (period === '今年') return { from: `${year}-01-01`, to: `${year}-12-31` }
  const start = new Date(year, month - 3, 1)
  return {
    from: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-01`,
    to: `${year}-${String(month).padStart(2, '0')}-31`,
  }
}

export type ReportPeriod = '月' | '近6個月' | '年'

export function reportRangeForPeriod(period: ReportPeriod, anchorMonth = monthKey(todayIso())) {
  const [year, month] = anchorMonth.split('-').map(Number)
  if (period === '月') return { from: `${anchorMonth}-01`, to: `${anchorMonth}-31` }
  if (period === '年') return { from: `${year}-01-01`, to: `${year}-12-31` }
  const start = new Date(year, month - 6, 1)
  return {
    from: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-01`,
    to: `${anchorMonth}-31`,
  }
}

export function monthSequence(from: string, to: string) {
  const [startYear, startMonth] = from.slice(0, 7).split('-').map(Number)
  const [endYear, endMonth] = to.slice(0, 7).split('-').map(Number)
  const result: string[] = []
  let year = startYear
  let month = startMonth
  while ((year < endYear || (year === endYear && month <= endMonth)) && result.length < 12) {
    result.push(`${year}-${String(month).padStart(2, '0')}`)
    month += 1
    if (month === 13) { month = 1; year += 1 }
  }
  return result
}
