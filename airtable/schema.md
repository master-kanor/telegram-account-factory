# Airtable schema

Deployed base: `Telegram Account Factory` — `appdxEOggTZxLzRC1`
(`Accounts` `tbl43Hk5nO6USkvkb`, `Failures` `tblVMnWQwbhVpJFcu`).

To create it elsewhere, make both tables in one base. `AIRTABLE_BASE_ID` is the part after `app` in the base URL. The workflow sends `typecast: true`, so Airtable will create missing select options, but checkbox and number fields must be the right type to keep the data clean. In the deployed base `Status`, `Stage`, `Source` and `Phone` are single-line text; convert them to single select later if you want colour-coded stages.

## Table `Accounts` (`AIRTABLE_ACCOUNTS_TABLE`)

| Field | Type | Written by |
| --- | --- | --- |
| `Phone` | Single line text | E.164 number from the HeroSMS activation |
| `Telegram ID` | Single line text | Telegram user id returned by GramJS `getMe` |
| `First Name` | Single line text | Random first name (or Telegram-provided value) |
| `Last Name` | Single line text | Random last name (or Telegram-provided value) |
| `Username` | Single line text | `@username` assigned after sign-up |
| `Status` | Single select: `active`, `registered_needs_import` | `active` when open-teleset import succeeded |
| `Open-Teleset Imported` | Checkbox | `true` when `/api/accounts/add-session` succeeded |
| `Is New Account` | Checkbox | `true` when Telegram `signUp` was used (not `signIn`) |
| `Session Length` | Number (integer) | Length of the string session, never the session itself |
| `Activation ID` | Number | HeroSMS activation id |
| `Country ID` | Number | HeroSMS country id of the purchased offer |
| `Cost` | Currency or Number (precision 2+) | Price in USD |
| `Import Error` | Long text | Only set when the open-teleset import failed |
| `Created At` | Date/time (ISO) or Single line text | `new Date().toISOString()` |
| `Source` | Single line text | Constant `herosms` |

## Table `Failures` (`AIRTABLE_FAILURES_TABLE`)

| Field | Type | Notes |
| --- | --- | --- |
| `Stage` | Single select: `no_offer`, `buy_failed`, `start_failed`, `otp_timeout`, `complete_failed`, `2fa_required` | Failure stage |
| `Error` | Long text | Upstream message, truncated to 900 chars |
| `Phone` | Single line text | Set when an activation existed |
| `Activation ID` | Number | Set when a purchase succeeded |
| `Cost` | Currency or Number | Cost of the cancelled activation |
| `Created At` | Date/time (ISO) or Single line text | Row creation time |
| `Source` | Single line text | Constant `herosms` |

## Recommended views

- Accounts: `Active` filtered on `Status = active`, sorted by `Created At` descending.
- Failures: `By stage` grouped by `Stage`.
- Accounts: `Needs import` filtered on `Status = registered_needs_import` for manual retry or cleanup.

The session string is returned by the registration service and sent only to open-teleset. It is intentionally not stored in Airtable.
