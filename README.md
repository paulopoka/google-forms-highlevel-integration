# Google Forms → HighLevel Integration (Google Apps Script)

A serverless integration that pushes Google Forms submissions into **HighLevel** (LeadConnector API v2) as contacts, notes and pipeline opportunities. It needs no paid automation tools (Zapier, Make, or HighLevel's premium workflow triggers).

## The problem

A mortgage brokerage collected pre-qualification leads through Google Forms: one Portuguese form and one multilingual form (Portuguese, Spanish and English). The leads had to reach the CRM's sales pipeline automatically. The native options required a paid plan or a third-party automation subscription, so I built the integration directly against the HighLevel API with Google Apps Script. It runs for free on Google's infrastructure.

## How it works

```mermaid
flowchart LR
    A[Google Form<br/>submission] -->|onFormSubmit trigger| B[Apps Script]
    T[Time-driven trigger<br/>every 10 min] -->|safety-net sweep| B
    B --> C{Already sent?}
    C -->|yes| X[Skip]
    C -->|no| D[Parse answers]
    D --> E[POST /contacts/upsert]
    E --> F[POST /contacts/:id/notes]
    F --> G[POST /opportunities/upsert]
    G --> H[Mark response as sent]
```

For each new response the script:

1. **Upserts the contact** (name, phone, email, source, tags), so a returning lead updates the existing contact instead of creating a duplicate.
2. **Adds a note** to the contact with every answer, formatted as a readable summary.
3. **Upserts an opportunity** in the configured pipeline and stage.

## Technical details

### Two trigger paths, one processing function

- **`onFormSubmit` installable triggers** (one per form) give near-real-time delivery.
- **A time-driven trigger** (`varrerPendentes`, every 10 minutes) re-scans the last 24 hours of responses and sends anything that was missed, for example because of an API error, a timeout or Apps Script quota hiccups.

Both paths call the same function, `processar_()`, so the delivery logic lives in one place.

### Identifying which form fired

A single script handles several forms. In that setup, `e.source` is not a reliable way to tell which form triggered the event. The script looks up the trigger that fired through `e.triggerUid` and reads its `getTriggerSourceId()`. For the multilingual form, where `e.response` proved unreliable, the handler sweeps the last 15 minutes of that form's responses instead of trusting the event payload.

### Idempotency and concurrency

- The IDs of responses already sent are stored in `PropertiesService` (`HL_ENVIADOS`, a rolling window of the last 300). A response is never sent twice, even when the real-time trigger and the safety-net sweep overlap.
- `LockService.getScriptLock()` serializes processing, so two executions can't read and write the "sent" list at the same time.
- `HL_DESDE` stores the installation timestamp, so responses received before the integration went live are never back-filled by accident.

### Parsing two different form layouts

- **Single-language form:** each answer is matched to a field by testing the question title against a regex (`CAMPOS`). This makes the parser robust to reordering and small wording changes.
- **Multilingual form:** the first question picks the language, and each language section repeats the same 16 questions in the same order. The parser drops non-question items (page breaks, section headers, images, videos) and maps every question ID to a field by its position. The chosen language becomes a tag (`form-pt`, `form-es` or `form-en`).

### Data validation

HighLevel rejects a contact whose email or phone is malformed. Before sending, the script validates both fields:

- An invalid value is left out of the contact fields but kept in the note, so no information is lost.
- If neither an email nor a phone is valid, upsert isn't possible. The script falls back to `POST /contacts/` and creates the contact by name only.

### API client and caching

- `api_()` is a small wrapper around `UrlFetchApp` that adds the Bearer token, the API `Version` header and JSON handling. It uses `muteHttpExceptions` and throws an error that includes the HTTP status, the endpoint and the response body, which makes the execution log easy to debug.
- Pipeline and stage IDs are looked up **by name** (`GET /opportunities/pipelines`) and cached in script properties. Configuration stays human-readable, and only the first run pays for the extra API call.

### Security

There are no credentials or account identifiers in the source code. The API token, the location ID and the form IDs are all read from **Script Properties**, so the code can be shared publicly without exposing anything.

## HighLevel API endpoints used

| Method | Endpoint                         | Purpose                                        |
|--------|----------------------------------|------------------------------------------------|
| POST   | `/contacts/upsert`               | Create or update the contact by email/phone    |
| POST   | `/contacts/`                     | Fallback when there's no valid email or phone  |
| POST   | `/contacts/{contactId}/notes`    | Attach the full form answers                   |
| GET    | `/opportunities/pipelines`       | Resolve pipeline and stage IDs by name         |
| POST   | `/opportunities/upsert`          | Create or update the opportunity               |

## Setup

1. Create a project at [script.google.com](https://script.google.com) and paste `Code.gs`.
2. In HighLevel, create a **Private Integration** with these scopes: contacts (read and write) and opportunities (read and write). Copy the token.
3. In Apps Script, open **Project Settings → Script Properties** and add:

| Property          | Required | Description                                                      |
|-------------------|:--------:|------------------------------------------------------------------|
| `HL_TOKEN`        | yes      | HighLevel Private Integration token                              |
| `HL_LOCATION_ID`  | yes      | HighLevel location (sub-account) ID                              |
| `FORM_SINGLE_ID`  | yes      | ID of the single-language form                                   |
| `FORM_MULTI_ID`   | yes      | ID of the multilingual form                                      |
| `PIPELINE_SINGLE` | no       | Pipeline for the single-language form (default: `Pre-Qualification`) |
| `PIPELINE_MULTI`  | no       | Pipeline for the multilingual form (default: `Pre-Qualification`)    |
| `HL_STAGE_NAME`   | no       | Stage that new opportunities go into (default: `New Lead (Form)`)    |
| `TIMEZONE`        | no       | Time zone for the date in the note (default: the project's time zone) |

4. Adjust the regexes in `CAMPOS` to match your question titles.
5. Run `testarFormularioSimples` and `testarFormularioMultilingue` to create test contacts in HighLevel. Delete them afterwards.
6. Run `instalarGatilho` **once**. It creates one submit trigger per form plus the 10-minute safety-net trigger. Apps Script will ask you to authorize access to Forms, external requests and trigger management.

> A form's ID is the part between `/d/` and `/edit` in its edit URL.

## Utility functions

| Function                       | What it does                                                         |
|--------------------------------|----------------------------------------------------------------------|
| `verGatilhos()`                | Lists the installed triggers                                         |
| `varrerPendentes()`            | Manually sends any response that hasn't reached HighLevel yet        |
| `enviarPerdidasNaInstalacao()` | Sends multilingual responses received just before the triggers were installed |

## Limitations

- The "already sent" list keeps the last 300 response IDs. That is plenty for a 24-hour sweep window, but very high-volume forms would need a larger store, such as a spreadsheet.
- The multilingual parser depends on every language section keeping the same question order.
- Apps Script quotas apply, including the daily `UrlFetchApp` call limit and execution time limits.

## Tech stack

Google Apps Script (`FormApp`, `UrlFetchApp`, `PropertiesService`, `LockService`, `ScriptApp`) · HighLevel / LeadConnector API v2 · REST · JSON

## License

MIT
