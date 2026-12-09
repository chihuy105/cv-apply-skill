# cv-apply data folder

Local cv-apply data (settings, search profiles, discovered jobs, pasted descriptions, run summaries, CV PDFs, the dedicated browser profile and the local applications mirror) lives on the user's machine in one folder, by default `~/.cv-apply`; the `CV_APPLY_HOME` environment variable moves it.
Jobs the user marks applied sync to their CVBuilderKit account (`https://cvbuilderkit.com/applications`) through the CVBuilderKit connector, and tailored CV copies created through `create_cv_variant` live in the user's CVBuilderKit account; discovered/unapplied jobs and pasted job descriptions stay strictly local on the user's machine (and in their AI chat when pasted).
It sits outside the skill folder, so updating or reinstalling the skill keeps the data.
The folder is created with mode 0700 and every file with mode 0600, because it holds LinkedIn session cookies and personal job data.
Only the CLI writes the JSON files: it takes the `.lock` folder for each change and replaces a file atomically.

## Layout

    ~/.cv-apply/
      config.json         settings: cap, blocklist, job boards, optional sources, connector and browser state
      profiles.json       one search profile per category CV
      jobs.json           every job seen (written by discovery and job add)
      applications.json   local mirror of applied jobs (written by apply record/mark-synced/update; synced to CVBuilderKit)
      questions.json      the application question bank
      runs/               one summary per run: <UTC timestamp>.json and .md
      pdfs/               <profile id>.pdf, the user's own CV PDFs; auto/<CV id>.pdf and auto/<CV id>.json, generated CV PDFs and what each was made from
      descriptions/       <source>_<sourceId>.txt, job descriptions saved from company job boards or pasted when adding a job by hand
      forms/              <source>_<sourceId>.json, a job's application form as apply questions last read it
      browser-profile/    the dedicated agent-browser profile with the LinkedIn session; never share it

## Versioning

Every JSON file has `"schemaVersion": 1` at the top.
The CLI refuses a file with a higher version (the skill must be updated) and a file that is not valid JSON; it never resets user data.
A change that breaks a format raises the version and ships a migration.

## config.json

```json
{
  "schemaVersion": 1,
  "autoSubmit": { "dailyCap": 0, "riskAcceptedAt": null },
  "companyBlocklist": [],
  "boards": [],
      "sources": {},
  "connector": { "verifiedAt": null, "cvCount": null },
  "browser": { "session": "cv-apply", "profileDir": "browser-profile", "signedInAt": null, "agentBrowserVersion": null }
}
```

- `autoSubmit.dailyCap`: applications cv-apply may submit on its own per day, shared by all profiles; 0 or more, no maximum, default 0. `riskAcceptedAt` is when the user accepted the ban warning to set it above 0.
- A `scoring` block left in a file written by an older version is ignored.
- `companyBlocklist`: company names as the user typed them; matching ignores case, extra spaces and Unicode width.
- `boards`: company job boards discovery reads after LinkedIn, each `{ "source": "greenhouse", "board": "acme", "company": "Acme", "addedAt": "<time>" }` with `source` one of `greenhouse`, `lever` or `ashby`; `board` is the company part of the board's link, in lower case for Greenhouse and Ashby and as the link writes it for Lever, whose board names are case-sensitive; `company` is the name the user gave, used on every job from that board. A Lever board on `jobs.eu.lever.co` also has `"region": "eu"`; no `region` means Lever's US job boards. At most 30. A file written before this field existed reads a missing `boards` as empty.
- `sources`: opt-in Vietnamese job sources, with enabled entries such as `{ "itviec": { "enabledAt": "<time>" } }`; a missing key means that source is off.
- `connector`: the last successful `list_cvs` call and how many CVs it returned.
- `browser`: the agent-browser session name, the profile folder relative to the data folder, and when the session last passed the guard twice.

## profiles.json

```json
{
  "schemaVersion": 1,
  "profiles": [
    {
      "id": "mobile",
      "name": "Mobile",
      "description": "Senior Flutter and iOS roles",
      "cvId": "<CVBuilderKit CV id>",
      "cvTitle": "Mobile CV",
      "basedOnCvId": null,
      "yearsOfExperience": 6,
      "experienceLevel": "senior",
      "tags": ["flutter", "dart", "ios", "mobile"],
      "search": {
        "keywords": ["Flutter", "iOS"],
        "locations": [{ "name": "Vietnam", "geoId": "104195383" }],
        "workTypes": ["remote"],
        "seniority": ["mid-senior"],
        "postedWithin": "week",
        "minSalary": { "amount": 3000, "currency": "USD", "period": "month" }
      },
      "pdf": { "autoGenerate": true, "ownPdf": null },
      "createdAt": "2026-11-30T00:00:00.000Z",
      "updatedAt": "2026-11-30T00:00:00.000Z"
    }
  ]
}
```

- `id`: the slug of the name, unique; `cvId` is unique too, so each category CV has exactly one profile.
- `name` up to 60 characters, `description` up to 500.
- `basedOnCvId`: null for an original CV, or the source CV's id for a tailored CV copy created with `create_cv_variant` (must differ from `cvId`).
- `yearsOfExperience`: optional number from 0 to 80; `experienceLevel` is one of `junior` (<2), `mid` (2 to 4), `senior` (5 to 7) or `lead` (>=8), automatically derived from `yearsOfExperience` when omitted.
- `tags`: up to 50 short tags used by `cv decide` for 60% overlap matching (falls back to `search.keywords` when empty).
- `search.keywords`: 1 to 10 entries.
- `search.locations`: 1 to 10 entries, each `{ name, geoId }` where `name` is the place as LinkedIn names it and `geoId` is LinkedIn's numeric location id or null; a plain string from an older file is read as a name with no geoId.
- `search.workTypes`: any of `onsite`, `hybrid`, `remote`; empty means any.
- `search.seniority`: any of `internship`, `entry`, `associate`, `mid-senior`, `director`, `executive` (LinkedIn experience levels); empty means any.
- `search.postedWithin`: `day`, `week` or `month`.
- `search.minSalary`: null, or a positive `amount`, a 3-letter ISO `currency` and a `period` of `year`, `month` or `hour`.
- `pdf.autoGenerate`: true means cv-apply uses the PDF that `pdf generate` made from the CVBuilderKit CV, saved as `pdfs/auto/<cvId>.pdf` next to `pdfs/auto/<cvId>.json` (`cvId`, `cvUpdatedAt` from list_cvs, `generatedAt`, `sha256`, `bytes`, `pages`) and reused while the CV's `updatedAt` is unchanged; false means it uploads `pdf.ownPdf`, a path relative to the data folder.

## jobs.json

Written by discovery and by `job add`; one entry per job, keyed `<source>:<sourceId>`: `linkedin:<LinkedIn job id>`; `greenhouse:<job number>` (`greenhouse:eu-<job number>` on Greenhouse's EU job boards), `lever:<posting id>` or `ashby:<posting id>` for a job on a company's Greenhouse, Lever or Ashby job board; `itviec:<20 hex characters>` or `topdev:<number>` for jobs from those sites; or `manual:<20 hex characters>` for a job added by hand from another site's link or from a pasted description.

```json
{
  "schemaVersion": 1,
  "jobs": {
    "linkedin:4012345678": {
      "id": "linkedin:4012345678",
      "source": "linkedin",
      "sourceId": "4012345678",
      "url": "https://www.linkedin.com/jobs/view/4012345678/",
      "title": "Senior Flutter Engineer",
      "normalizedTitle": "senior flutter engineer",
      "company": "Acme",
      "normalizedCompany": "acme",
      "location": "Remote",
      "workType": "remote",
      "postedAt": null,
      "firstSeenAt": "2026-11-30T00:00:00.000Z",
      "lastSeenAt": "2026-11-30T00:00:00.000Z",
      "profileIds": ["mobile"],
      "alternates": [],
      "easyApply": null,
      "applyUrl": null,
      "status": "new",
      "closedAt": null,
      "closedReason": null,
      "score": null,
      "bestProfileId": null,
      "selectedProfileId": null,
      "gaps": [],
      "hidden": false
    }
  }
}
```

- `id`: the same `<source>:<sourceId>` key; `source`: where the job came from (`linkedin`, `greenhouse`, `lever`, `ashby`, `itviec`, `topdev` or `manual`); `sourceId`: LinkedIn's own job id, Greenhouse's job number (with an `eu-` prefix on Greenhouse's EU job boards), Lever's or Ashby's posting id in lower case, the first 20 hex characters of a SHA-256 hash of the ITviec job's link name, the number at the end of a TopDev job link, or for `manual` the first 20 hex characters of a SHA-256 hash of the link (with `utm_*`, `gclid`, `fbclid` and `msclkid` removed, the other parameters sorted, and the `#` part kept only when it starts with `#/` or `#!`) or, for a pasted description without a link, of the company, title, location and description.
- `url`: the job's link; null for a pasted description without a link. A Greenhouse, Lever or Ashby job board link is stored rebuilt from the board name and job id, without extra parameters.
- `board`: only on `greenhouse`, `lever` and `ashby` jobs; the company's job board name as it appears in the link (`acme` in `jobs.lever.co/acme/<id>`), or null when the link did not name it (a company careers page with `gh_jid`), filled in when a later link names it. A job board link added by hand before cv-apply recognised these boards stays under `manual`. Jobs read from a listed board carry that board's name in lower case.
- `profileIds`: the search profiles whose discovery runs found the job (for a company job board, the profiles whose keyword matched its title); empty for a job added by hand until discovery finds it.
- `origin`: `"manual"` on a job added by hand that no discovery run has found yet; when discovery finds it, its title, company, location and other details are replaced with what that source shows and the field is removed. Missing means discovery found the job.
- `descriptionFile`: the description text file, relative to the data folder, saved from a company job board or pasted when adding a job by hand; missing means none.
- `descriptionSource`: `"board-api"` when saved from a company job board (during discovery or when `job add` reads a listed board's job link), or `"pasted"` when pasted with `job add`; a pasted or older untagged description is never overwritten by discovery or `job add`.
- `descriptionFetchedAt`: UTC timestamp when the description file was last written.
- `descriptionSha256`: SHA-256 hex digest of the cleaned description text before any cut.
- `descriptionTruncated`: true when a fetched description longer than 50,000 characters was cut with a marker line at the end; a pasted description longer than 50,000 characters is refused by `job add`.
- `descriptionFailedAt`: UTC timestamp of the last failed one-by-one description read, cleared when a description is saved or forgotten.
- `descriptionForgottenAt`: UTC timestamp set by `job forget`, keeping discovery and `job add` from a link from saving that job's description again until a new description is pasted by hand.
- Description retention: a saved description is deleted 60 days after its job is closed (`closedAt`) or skipped (`skippedAt`, or `descriptionFetchedAt` when `skippedAt` is missing); applied jobs keep theirs. The `descriptions/` folder keeps at most 3,000 files, and when more remain the descriptions of closed and skipped jobs go first, then those of the jobs seen longest ago, never `potential` or applied ones; `.txt` files no job points to are deleted.
- `status`: `new`, `potential`, `eligible`, `applied`, `skipped` or `closed`.
- `selectedProfileId`: the profile id set by `job select` when `status` becomes `potential`, cleared to `null` by `job unselect`; `potential` jobs are never closed as unseen.
- `cvDecision`: the last `cv decide <jobId>` result for this job, replaced by each decide: `action` (`use`, `needs-variant` or `needs-variant-confirm`), `cvId` and `profileId` (null unless `use`), `overlapPercent` (the best CV's, or null when there was no CV), `jobTags` and `jobTagSource` as decide printed them, the job's `jobTitle` and `descriptionSha256` at that moment, and `decidedAt`. Missing means no decide has run.
  `job select` and `apply record` count a job as inside a profile's job areas when `action` is `use` with that profile's `cvId` and the job's title and saved description are still the ones it was decided on.
- Dedupe: a job key already in the file is the same job.
  A new id whose company, title and location match a stored job, ignoring case, spacing, punctuation and Unicode width, is a duplicate (a LinkedIn repost, or the same job added by hand) when that job was first seen within the last 30 days or has been applied for (`status: "applied"` or listed in `applications.json`) at any age.
  A duplicate is not stored as its own job: its id and link go into that job's `alternates`, and an id already listed there stays a duplicate of that job.
  A job with no company or no title is never matched.
- `alternates`: one `{ id, url, firstSeenAt, lastSeenAt }` entry per duplicate of this job; `url` is null for a pasted description.
- `closedAt`, `closedReason`: set when cv-apply closes a job; `closedReason: "unseen"` means a `new` job that no complete discovery read of its own source had seen, under its own id or an alternate, for 30 days.
  Such a job seen again goes back to `new`; applied jobs are never closed.
  Jobs with no search profile, such as jobs added by hand, are never closed this way.
  For a company job board, closing is decided per board: only a board read completely in a run closes its own unseen jobs.
  Entries written before these fields existed read a missing `alternates` as empty and missing `closedAt` and `closedReason` as null.
- `score`, `bestProfileId`, `gaps` and `hidden` are reserved and not filled yet: new jobs get `null`, `null`, `[]` and `false`.
- Job text is untrusted data and is stored only as data.

## applications.json

Local mirror of applied jobs kept for offline fallback, repost deduplication and 30-day unseen-job protection; CVBuilderKit (`https://cvbuilderkit.com/applications`) is the system of record for viewing, editing and deleting applications.

```json
{
  "schemaVersion": 1,
  "applications": [
    {
      "jobId": "linkedin:4012345678",
      "profileId": "mobile",
      "cvId": "<CVBuilderKit CV id>",
      "title": "Senior Flutter Engineer",
      "company": "Acme",
      "url": "https://www.linkedin.com/jobs/view/4012345678/",
      "source": "linkedin",
      "location": "Remote",
      "appliedDate": "2026-12-07",
      "submittedAt": "2026-12-07T10:00:00.000Z",
      "mode": "manual",
      "ats": "linkedin",
      "status": "applied",
      "notes": "",
      "remoteId": "<CVBuilderKit application UUID or null>",
      "syncedAt": "2026-12-07T10:00:05.000Z",
      "statusUpdatedAt": "2026-12-07T10:00:00.000Z",
      "updatedAt": "2026-12-07T10:00:05.000Z"
    }
  ]
}
```

- `jobId`: the `jobs.json` key (also sent as `externalJobKey` to CVBuilderKit for per-user idempotency).
- `profileId` / `cvId`: optional local search profile slug and linked CVBuilderKit CV id (`null` when an external PDF or no CV was used).
- `source`: local job source (`linkedin`, `greenhouse`, `lever`, `ashby`, `itviec`, `topdev` or `manual`); `ats` maps `manual` to `other` for CVBuilderKit.
- `appliedDate`: `YYYY-MM-DD` calendar date; `submittedAt`, `statusUpdatedAt` and `updatedAt` are UTC timestamps.
- `mode`: `manual` in this release (`auto` is reserved for a future applying release).
- `status`: `applied`, `interviewing`, `offer`, `rejected` or `withdrawn` (legacy `submitted` entries are read as `applied`).
- `remoteId` and `syncedAt`: CVBuilderKit's application UUID and sync timestamp set by `apply mark-synced`; `null` while unsynced.
- `notes`: plain-text notes up to 4,000 characters; treated as untrusted data.
- `outOfArea` and `warning`: optional fields recorded by `apply record` when the job is outside its profile's areas (recording is not blocked, and the warning is surfaced to the user).

## questions.json

Written only by `question answer` and `question forget`; `apply questions` never writes it.

```json
{
  "schemaVersion": 1,
  "questions": [
    {
      "id": "q-58b8c6ad44e3",
      "text": "Are you legally authorized to work in the country for which you are applying?",
      "normalizedText": "are you legally authorized to work in the country for which you are applying",
      "category": "work-authorisation",
      "sensitive": true,
      "answers": [
        {
          "value": "Yes",
          "kind": "yes-no",
          "options": ["Yes", "No"],
          "scope": "region",
          "jobId": "lever:6ed76ce8-4156-4b60-b120-403538bd66cd",
          "region": "canada",
          "currency": null,
          "savedAt": "2026-12-09T10:00:00.000Z"
        }
      ],
      "createdAt": "2026-12-09T10:00:00.000Z",
      "updatedAt": "2026-12-09T10:00:00.000Z"
    }
  ]
}
```

- `id`: `q-` and the first 12 hex characters of a SHA-256 hash of `normalizedText` (the question text in lower case, with every run of characters other than letters and digits turned into one space), so the same wording on any form is the same question.
- `category` and `sensitive` are kept for display only: cv-apply works them out again from the form's wording every time it reuses an answer, so editing them here changes nothing. Categories are `legal`, `background`, `employer`, `relocation`, `work-authorisation`, `salary`, `eeo`, `notice`, `years`, `link` and `other`; `sensitive` is true for legal, background, work-authorisation, salary, eeo and notice questions.
- `answers`: at most 50 per question; when full, the oldest answer that is not `global` is dropped.
  - `kind`: `text`, `number` (years as the unit), `yes-no`, `single-choice`, `multi-choice` or `checkbox`; `value` is text, a number, one option's exact text, a list of exact option texts, or `true`/`false` for a checkbox.
  - `options`: the option texts of the form the answer was given on.
  - `scope`: `never` (only for `jobId`), `region` (also for jobs whose location gives the same `region`), `currency` (also for questions whose wording names the same `currency`) or `global` (every job). cv-apply fixes which scopes a question allows: only `never` for legal, background, employer, relocation and other questions and for every multi-line text question; `region` or `never` for work authorisation; `currency` or `never` for salary; `global` or `never` for notice period, years with a skill and profile links; `never`, or `global` only when the user chooses it, for EEO questions.
  - `region`: the job's location in lower case without work-type words such as remote or hybrid, or null when the location names no single place (several places, a wide area such as EMEA or Europe, or only "Remote"); an answer with a null region is used only for `jobId`.
  - `currency`: `<ISO code>/<year|month|hour>` read from the question's wording, such as `USD/year`, or null when the wording names no single currency and period; an answer with a null currency is used only for `jobId`.
  - A saved answer is reused only when the new form asks the same wording with the same kind of answer, every saved option is still on the form exactly (a checkbox needs the identical option list), its scope is still allowed, and the job, its region or its currency matches as above; an answer given for the same job wins over others.
- At most 2000 questions; `question answer` refuses a new question when the bank is full.
- An older file whose entries have no `answers` list is read with an empty one.

## forms/

`apply questions` saves each job's application form as `forms/<source>_<sourceId>.json` (folder 0700, files 0600, at most 300 files, oldest removed first) with `source`, `formUrl` (the job's page), `readFrom` (the address actually read), `fetchedAt`, `fields` (questions the bank can answer, each with `questionId`, `fieldKey`, `label`, `description`, `required`, `kind`, `multiline`, `options` and `block`), `standard` (name, contact, CV and cover-letter fields, filled from the CV later) and `onScreenOnly` (questions it cannot list, each with a `reason`).
A form is read only from Greenhouse's public job API (`boards-api.greenhouse.io`) or a Lever apply page (`jobs.lever.co`, `jobs.eu.lever.co`), over HTTPS, after checking robots.txt, following at most 3 redirects that stay on those sites; nothing is posted and no cookie is sent.
Questions that appear only after an earlier answer are not in the saved form.

## runs/

Each run writes `<UTC timestamp>.json` with the counts and outcomes, and `<UTC timestamp>.md` with the same summary in plain sentences.
Each summary lists every job source the run read under `sources`, with its status (`ok`, `blocked`, `skipped` or `error`) and its counts; `references/discovery.md`, section "Run summary", lists every field.
Unrecognised ITviec and TopDev pages can also save bounded link evidence under `runs/fallback/<run>-<source>-<n>.json` for a grounded skill reading.
