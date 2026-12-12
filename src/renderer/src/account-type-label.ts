import type { AccountType } from '../../shared/account'

export function accountTypeLabelKey(type: AccountType): string {
  return {
    local: 'accountTypeLocal', fresh_rss: 'accountTypeFreshRSS',
    google_reader: 'accountTypeGoogleReader', fever: 'accountTypeFever'
  }[type]
}
