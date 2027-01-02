# cv-apply data folder

Local cv-apply data (settings, search profiles, discovered jobs, pasted descriptions, run summaries, CV PDFs, the dedicated browser profile and the local applications mirror) lives on the user's machine in one folder, by default `~/.cv-apply`; the `CV_APPLY_HOME` environment variable moves it.
Jobs the user marks applied sync to their CVBuilderKit account (`https://cvbuilderkit.com/applications`) through the CVBuilderKit connector, and tailored CV copies created through `create_cv_variant` live in the user's CVBuilderKit account; discovered/unapplied jobs and saved or pasted job descriptions stay local on the user's machine by default, and sync to the user's confirmed CVBuilderKit account only if the user opted in once to the CVBuilderKit job inbox (`inbox upload on --accept-upload`). Diversity (EEO), background-check, and legal-consent answers, plus local PDF CVs added with `cv local add`, never leave this computer (except that a local PDF CV is uploaded to the employer's job form when the user applies).
It sits outside the skill folder, so updating or reinstalling the skill keeps the data.
The folder is created with mode 0700 and every file with mode 0600, because it holds LinkedIn session cookies and personal job data. Before reusing existing storage or opening a browser, cv-apply verifies ownership, real paths (refusing symlinks and aliases), and private modes (0700 for directories, 0600 for files).
Only the CLI writes the JSON files: it takes the `.lock` folder for each change and replaces a file atomically.

## Layout

    ~/.cv-apply/
      config.json         settings: cap, blocklist, job boards, optional sources, connector and browser state, applying switches and the applicant details
      profiles.json       one search profile per category CV
      jobs.json           every job seen (written by discovery and job add)
      applications.json   local mirror of applied jobs (written by apply record/mark-synced/update; synced to CVBuilderKit)
      questions.json      the application question bank
      inbox.json          lazy-created (mode 0600) local mirror of CVBuilderKit job inbox entries and active claims, keyed per account and job
      feedback.json       lazy-created (mode 0600) local rejection feedback, dismissed suggestions, and ignoredInboxRevisions tombstones
      pending.json        pending submits, atomic send claims, send-token hashes and the daily limits state
      schedule.json       lazy-created (mode 0600) daily schedule: the job (time, paths, plugin id, recorded network), `lastCheck` (outcome of the last `schedule check`) and the last 60 starts with their outcome
      schedule/           lazy-created (mode 0700) by schedule on or schedule check: launch.mjs (the launcher the job starts), work/ (the empty working folder of the agent) and job.log (errors only, cut to 256 KB)
      priorities.md       optional job priority rules file (v1 grammar, mode 0600, never created by init, PR 124 storage-verified on read and write; written atomically via priorities install or priorities sync, treated strictly as untrusted data)
      priorities.md.bak   single backup (mode 0600) of the previous priorities.md, created atomically only when priorities install or priorities sync replaces a differing file and preserved across identical no-op refreshes
      runs/               one summary per run: <UTC timestamp>.json and .md, plus shortlist/<runId>.json, itviec-reader/<runId>.json and fallback/<run>-<source>-<n>.json
      pdfs/               <profile id>.pdf, the user's own CV PDFs; auto/<CV id>.pdf and auto/<CV id>.json, generated CV PDFs and what each was made from; local/<local CV id>/, the local PDF CVs added with cv local add
      descriptions/       <source>_<sourceId>.txt, job descriptions saved from company job boards or pasted when adding a job by hand
      forms/              <routeSource>_<routeSourceId>.json, a route's application form as apply questions or apply fill last read it
      submissions/        <source>_<sourceId>/, a job's apply plan, screenshots and confirmation
      handoff/            <source>_<sourceId>/<First>_<Last>_<Profile>_CV.pdf, temporary upload-ready copy of the CV PDF staged by apply handoff (deleted on apply record, apply browser-abort, or after 7 days)
      browser-profile/    the dedicated agent-browser profile with the LinkedIn session; never share it
      itviec-profile/     legacy ITviec profile (mode 0700), no longer created by discovery and kept only for source discard-profile itviec
      topdev-profile/     legacy TopDev profile (mode 0700), no longer created or opened; left untouched if present
      form-profile/       the throwaway profile of the form window, deleted after each application
      form-upload/        the copy of the CV PDF attached to the form, named <First>_<Last>_CV.pdf from the confirmed applicant; deleted with form-profile/
      .apply-lock/        present while an application is in progress (at most two hours), holding owner.json with jobId, lockId, optional runId, takenAt, and pid

`schedule on` also writes one file outside the data folder, the macOS job `~/Library/LaunchAgents/com.cvbuilderkit.cv-apply.daily.<home id>.plist` (mode 0600), which `schedule off` deletes.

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
  "browser": { "profileDir": "browser-profile", "signedInAt": null, "agentBrowserVersion": null },
  "apply": { "sources": {}, "linkedinApplyRiskAcceptedAt": null, "linkedinOff": null },
  "applicant": null
}
```

- `autoSubmit.dailyCap`, optional `autoSubmit.linkedinDailyCap`, and optional `autoSubmit.otherSitesDailyCap`: separate daily limits for LinkedIn and for other job sites (ITviec, Greenhouse, Lever, Ashby), LinkedIn 0 to 4 and other job sites 0 to 10 (default 0); `otherSitesDailyCap` may also be the string `"unlimited"` (set with `cap set other unlimited --accept-risk`), which means no daily cap for other job sites. When `linkedinDailyCap` or `otherSitesDailyCap` is missing or `null`, it inherits `dailyCap`, so existing configs keep their stored limit on both LinkedIn and other sites until the user changes one. LinkedIn sends and pending submits (`mode` `assisted` or `auto`) count only against LinkedIn's limit, and non-LinkedIn sends and pending submits count only against the other-sites limit, per calendar day in this computer's time zone. `cap show` inspects both limits and today's usage; `cap set <n> [--accept-risk]` sets both to `<n>` (clearing the split keys), `cap set linkedin <n> [--accept-risk]` sets only LinkedIn's limit, and `cap set other <n> [--accept-risk]` sets only the other-sites limit; `autoSubmit.dailyCap` stays synced with LinkedIn's limit. `cap set` refuses more than 10; a file written by an older version with a higher number keeps it, cv-apply uses 10, and `status` shows `ceilingApplied: true` under `apply.cap.linkedin` / `apply.cap.otherSites` (and `apply.cap`). `riskAcceptedAt` is when the user accepted the warning to set a limit above 0.
- A `scoring` block left in a file written by an older version is ignored.
- `companyBlocklist`: company names as the user typed them; matching ignores case, extra spaces and Unicode width.
- `boards`: company job boards discovery reads after LinkedIn, each `{ "source": "greenhouse", "board": "acme", "company": "Acme", "addedAt": "<time>" }` with `source` one of `greenhouse`, `lever` or `ashby`; `board` is the company part of the board's link, in lower case for Greenhouse and Ashby and as the link writes it for Lever, whose board names are case-sensitive; `company` is the name the user gave, used on every job from that board. A Lever board on `jobs.eu.lever.co` also has `"region": "eu"`; no `region` means Lever's US job boards. Optional `"locationFilter"` (`"vietnam"` or `"apac-remote"`) restricts which board jobs are kept, and optional `"preset"` (`"vietnam-it"` or `"apac-remote-it"`) marks preset-owned boards so `board remove-preset` removes only them. At most 50. A file written before this field existed reads a missing `boards` as empty.
- `sources`: opt-in Vietnamese job sources, with enabled entries such as `{ "itviec": { "enabledAt": "<time>", "readerRiskAcceptedAt": "<time>" } }`; a missing key means that source is off.
  `readerRiskAcceptedAt` is written only when the user passes `--accept-risk` on `source read itviec --live` in a valid live Claude Code session, is kept by `source on itviec`, and is removed by `source off itviec`.
- `connector`: the last successful `list_cvs` call and how many CVs it returned.
- `browser`: the LinkedIn profile folder relative to the data folder, and when the LinkedIn session last passed the guard twice.
  The agent-browser session names are not stored: cv-apply derives them from the data folder's path (`cv-apply-<id>` for LinkedIn, `cv-apply-itviec-<id>` for legacy ITviec cleanup, and `cv-apply-form-<id>` for application forms), so each data folder has its own isolated windows.
  `status` reports only the LinkedIn identity under `browser.profileDir` and `browser.session`.
  Any legacy `topdev-profile` folder is no longer created or opened and is left untouched; `source discard-profile itviec` safely discards any legacy `itviec-profile` folder after verifying storage safety.
  A `session` left in a file written by an older version is ignored.
- `linkedinDetail`: `{ "perRun": <n> }`, written by `detail set`: how many new LinkedIn jobs' own pages one discovery run may open to save their descriptions (`discover` on the agent-browser path, `discover detail plan` on the Claude in Chrome path), 0 to 10; missing means 10, and a hand-edited number outside 0 to 10 is read as the nearer of the two. A run opens no more than today's remaining LinkedIn sends under LinkedIn's daily cap (`autoSubmit.linkedinDailyCap` / `autoSubmit.dailyCap`) plus 3, so none while LinkedIn's limit is 0 or used up (non-LinkedIn sends do not reduce it).
- `apply.sources`: job sites applying is on for, such as `{ "greenhouse": { "enabledAt": "<time>" } }`, set by `apply on` and removed by `apply off`; keys are `greenhouse`, `lever`, `ashby` and `linkedin`, a missing key means off, and every site is off by default.
- `apply.linkedinApplyRiskAcceptedAt` and `apply.linkedinOff`: written by `apply on linkedin --accept-risk` and by a LinkedIn verification, restriction or automation warning (`{ "reason", "at" }`, which also switches LinkedIn off). LinkedIn applying is off by default and is only turned on by the user with `apply on linkedin --accept-risk` after reading the warning.
- `apply.autopilot`: missing or null means autopilot is off (the default); `autopilot on --accept-risk` writes `{ "enabledAt", "riskAcceptedAt" }` and also turns `apply.unattended` on; `autopilot off` and `apply unattended off` set it back to null. `autopilot shortlist` refuses unless both are set.
- `apply.unattended`: missing or null means unattended sending is off (the default); `apply unattended on --accept-risk` writes `{ "enabledAt", "riskAcceptedAt", "aiAnswers" }` and `apply unattended off` sets it back to null, which turns AI answers off too. `aiAnswers` is null (the default) or `{ "enabledAt", "riskAcceptedAt" }`, written by `apply unattended ai-answers on --accept-risk` and set back to null by `apply unattended ai-answers off`; running `apply unattended on` again while it is on keeps it.
- `inbox`: optional block for the CVBuilderKit job inbox (`inboxSettings`):
  - `upload`: `null` (default; jobs stay strictly local) or `{ "decision": "granted" | "declined", "decidedAt": "<time>" }`, written by `inbox upload on --accept-upload` or `inbox upload off`.
  - `remoteSend`: `null` (default; approved auto-fillable jobs wait for `send` at the computer) or `{ "enabledAt": "<time>", "riskAcceptedAt": "<time>" }`, written by `inbox remote-send on --accept-risk` and cleared by `inbox remote-send off`.
  - `toolsMissingNoticedAt`: `null` or the UTC timestamp when `inbox tools-missing` first notified the user that the connector does not yet expose the job inbox tools.
- `jobCopy`: optional block for per-job CV description matching (`{ "enabledAt": string|null, "sources": { "<profileCvId>": { "cvId", "title", "confirmedAt" } }, "sync"?: { "accountEmail", "syncedAt", "remoteOn", "reportedOn", "reportedAt" } }`).
  `enabledAt` is `null` by default and toggled by `cv job-copy on` and `cv job-copy off`, and synced from CVBuilderKit by `cv job-copy sync`.
  `sources` remembers which CVBuilderKit CV a PDF-only search profile copies, set by `cv job-copy source`.
  `sync` (optional) records the last CVBuilderKit switch sync and reported local state (`accountEmail`, `syncedAt`, `remoteOn`, `reportedOn`, `reportedAt`), written by `cv job-copy sync` and `cv job-copy sync record`.
- `applicant`: null until `applicant set --confirmed` saves `{ firstName, lastName, email, phone, location, currentCompany, links, cvId, confirmedAt }`; `phone`, `location` and `currentCompany` may be null, and `links` holds at most 10 `{ label, url }` entries with https links. Every apply plan copies its contact fields from it, and `pdf generate` checks its name on the PDF.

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
      "review": null,
      "yearsOfExperience": 6,
      "experienceLevel": "senior",
      "tags": ["flutter", "dart", "ios", "mobile"],
      "search": {
        "keywords": ["Flutter", "iOS"],
        "locations": [{ "name": "Vietnam", "geoId": "104195383" }],
        "workTypes": ["remote"],
        "seniority": ["mid-senior"],
        "postedWithin": "week",
        "easyApplyOnly": false,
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
- `cvId`: a CVBuilderKit CV id, or a local PDF CV id (`local-` and 16 hex characters, see "pdfs/local/"), which is always an original CV, so its `basedOnCvId` stays null. For a local CV, `pdf` is `{ "autoGenerate": false, "ownPdf": "pdfs/local/<cvId>/<file name>" }`, and `pdf auto`, `pdf own` and `pdf generate` refuse the profile.
- `name` up to 60 characters, `description` up to 500.
- `basedOnCvId`: null for an original CV, or the source CV's id for a tailored CV copy created with `create_cv_variant` (must differ from `cvId`).
- `review`: only on a tailored CV copy (`basedOnCvId` set): `{ "verdict": "passed" | "flagged", "protectedFieldsMatch": true | false, "reviewedAt": "<time>" }` from the automatic review and the `create_cv_variant` response, saved by `profile upsert`; an upsert for the same CV without `review` keeps the saved one. `apply prepare` refuses a tailored copy without a review whose `protectedFieldsMatch` is true.
- `yearsOfExperience`: optional number from 0 to 80; `experienceLevel` is one of `junior` (<2), `mid` (2 to 4), `senior` (5 to 7) or `lead` (>=8), automatically derived from `yearsOfExperience` when omitted.
- `tags`: up to 50 short tags used by `cv decide` for 60% overlap matching (falls back to `search.keywords` when empty).
- `search.keywords`: 1 to 10 entries.
- `search.locations`: 1 to 10 entries, each `{ name, geoId }` where `name` is the place as LinkedIn names it and `geoId` is LinkedIn's numeric location id or null; a plain string from an older file is read as a name with no geoId.
- `search.locationMode`: `all` (default; every location is searched each run) or `fallback` (locations are searched in order and a run stops at the first location whose pages had at least one job card for that place that passes the blocklist and firm-limit check, continuing to the next location when no job left at a location fits); a profile saved without it is read as `all`.
- `profile upsert` takes each location as a name, `{ "name" }`, `{ "searchUrl" }` with an optional `name` (cv-apply reads the geoId from that LinkedIn search URL and refuses one without a geoId or whose place does not match the name), or `{ "name", "geoId" }` only when a saved profile already stores that same name and geoId; any other geoId is refused, so a location id always comes from LinkedIn.
- `search.workTypes`: any of `onsite`, `hybrid`, `remote`; empty means any.
- `search.onsiteSources`: optional list of job site ids (for example `["itviec"]`); when set, an on-site job from any other site fails the work-type check as a firm limit, so the profile can accept on-site jobs from one site only. Requires `onsite` in `search.workTypes`; unset means every site.
- `search.workTypeCountries`: optional map from a listed work type (`onsite`, `hybrid`, `remote`) to sorted 2-letter ISO country codes (for example `{"hybrid": ["VN"]}`) restricting where that work type is allowed; a missing key means no per-work-type country rule.
- `search.seniority`: any of `internship`, `entry`, `associate`, `mid-senior`, `director`, `executive` (LinkedIn experience levels); empty means any.
- `search.excludedLevels`: optional list of levels (`internship`, `fresher`, `junior`, `associate`, `mid-senior`, `director`, `executive`) skipped by cv-apply when stated in the job's title or description level lines; cannot overlap `search.seniority`, and a missing key means no excluded levels.
- `search.workRightCountries`: optional sorted list of up to 60 2-letter ISO country codes where the user can already work without visa sponsorship; a missing key means no work-right or visa-sponsorship check.
- `search.acceptedTimezones`: optional sorted unique list of up to 60 canonical 2-letter ISO country codes or known region IDs (such as `AU` or `NORTH_AMERICA`) whose working hours the user explicitly accepted.
  Saving `[]` or `null` omits it, and when omitted default time-zone matching is unchanged.
- `search.postedWithin`: `day`, `week` or `month`.
- `search.easyApplyOnly`: true sends LinkedIn's Easy Apply filter (`f_AL=true`) so the search lists only Easy Apply jobs; false (the default) lists every job.
- `search.minSalary`: null, or a positive `amount`, a 3-letter ISO `currency` and a `period` of `year`, `month` or `hour`.
- `pdf.autoGenerate`: true means cv-apply uses the PDF that `pdf generate` made from the CVBuilderKit CV, saved as `pdfs/auto/<cvId>.pdf` next to `pdfs/auto/<cvId>.json` (`cvId`, `cvUpdatedAt` from list_cvs, `generatedAt`, `sha256`, `bytes`, `pages`) and reused while the CV's `updatedAt` is unchanged; false means it uploads `pdf.ownPdf`, a path relative to the data folder. `cv delete record` deletes both files of a CV after `delete_cv` deleted it on CVBuilderKit.

## pdfs/local/

One folder per local PDF CV, `pdfs/local/<cvId>/`, written by `cv local add` (folder mode 0700, files 0600).
It holds the PDF under the user's own file name made safe (letters, digits, dots, dashes and underscores only; employers see this name on the uploaded file) and `meta.json` with `cvId`, `title` (the original file name without `.pdf`), `fileName`, `sha256`, `bytes`, `pages` and `addedAt`.
The id is `local-` and the first 16 hex characters of the PDF's sha256, so adding the same file again gives the same id; a PDF whose content no longer matches `sha256` counts as missing, and `status` then lists `pdf:<profile id>` for the profile that uses it.
`cv local remove` deletes the folder, and refuses while a profile uses it or an application is in progress.

## jobs.json

Written by discovery and by `job add`; one entry per job, keyed `<source>:<sourceId>`: `linkedin:<LinkedIn job id>`; `greenhouse:<job number>` (also on Greenhouse's EU job boards; a job saved by an earlier version from an EU job link keeps its `greenhouse:eu-<job number>` key and is not filled), `lever:<posting id>` or `ashby:<posting id>` for a job on a company's Greenhouse, Lever or Ashby job board; `itviec:<20 hex characters>` for ITviec jobs (existing legacy `topdev:<number>` records also remain readable); or `manual:<20 hex characters>` for a job added by hand from another site's link or from a pasted description.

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

- `id`: the same `<source>:<sourceId>` key; `source`: where the job came from (`linkedin`, `greenhouse`, `lever`, `ashby`, `itviec`, `manual`, or legacy `topdev` on existing records); `sourceId`: LinkedIn's own job id, Greenhouse's job number (with an `eu-` prefix only on a job an earlier version saved from an EU job link), Lever's or Ashby's posting id in lower case, the first 20 hex characters of a SHA-256 hash of the ITviec job's link name (existing legacy `topdev` jobs keep the number at the end of their link), or for `manual` the first 20 hex characters of a SHA-256 hash of the link (with `utm_*`, `gclid`, `fbclid` and `msclkid` removed, the other parameters sorted, and the `#` part kept only when it starts with `#/` or `#!`) or, for a pasted description without a link, of the company, title, location and description.
- `url`: the job's link; null for a pasted description without a link. A Greenhouse, Lever or Ashby job board link is stored rebuilt from the board name and job id, without extra parameters.
- `site` and `siteLabel`: optional local portal identifier and display label stored on `manual` jobs whose exact hostname matches a recognised portal (TopCV, VietnamWorks, CareerViet, Glints, Cake, ViecLam24h, JobsGO, NodeFlair); omitted for non-portal links and non-manual sources.
- `board`: only on `greenhouse`, `lever` and `ashby` jobs; the company's job board name as it appears in the link (`acme` in `jobs.lever.co/acme/<id>`), or null when the link did not name it (a company careers page with `gh_jid`), filled in when a later link names it. A job board link added by hand before cv-apply recognised these boards stays under `manual`. Jobs read from a listed board carry that board's name in lower case.
- `profileIds`: the search profiles whose discovery runs found the job (for a company job board, the profiles whose keyword matched its title); empty for a job added by hand until discovery finds it.
- `origin`: `"manual"` on a job added by hand that no discovery run has found yet; when discovery finds it, its title, company, location and other details are replaced with what that source shows and the field is removed. Missing means discovery found the job.
- `descriptionFile`: the description text file, relative to the data folder, saved from a company job board, a LinkedIn job page, a legacy ITviec headed detail page, or pasted when adding a job by hand or importing through `source read itviec --live`; missing means none.
- `descriptionSource`: `"board-api"` when saved from a company job board (during discovery or when `job add` reads a listed board's job link), `"detail-page"` when saved from the job's LinkedIn page or a legacy ITviec headed detail page, or `"pasted"` when pasted with `job add` or imported via `source read itviec --live`; a fetched description is only replaced by one from the same source, and a pasted or older untagged description is never overwritten by discovery or `job add`.
- `descriptionFetchedAt`: UTC timestamp when the description file was last written.
- `descriptionSha256`: SHA-256 hex digest of the cleaned description text before any cut.
- `descriptionTextSha256`: SHA-256 hex digest of the normalized description text (`normalizeText`), used for cross-location duplicate matching.
- `descriptionTruncated`: true when a fetched description longer than 50,000 characters was cut with a marker line at the end; a pasted description longer than 50,000 characters is refused by `job add`.
- `descriptionFailedAt`: UTC timestamp of the last failed one-by-one description read, LinkedIn job page read or legacy ITviec detail page read, cleared when a description is saved or forgotten.
- `descriptionFailedReason`: why the last LinkedIn job page or legacy ITviec detail page read of this job failed, one of `no-read` (the page read returned nothing cv-apply could use), `wrong-page` (the tab ended on another address), `wrong-job` (the page showed another job), `no-description` (no job description was found) or `robots-disallowed` (legacy ITviec `robots.txt` check); set with `descriptionFailedAt`, cleared with it, and missing after a failed company job board read.
- `descriptionForgottenAt`: UTC timestamp set by `job forget`, keeping discovery and `job add` from a link from saving that job's description again until a new description is pasted by hand.
- `easyApply`: true when the job's LinkedIn card or job page shows an Easy Apply button, false when its LinkedIn job page shows an external Apply button, null when not known.
- `directApply`: optional boolean on company-board jobs (`true` for Lever, Ashby, and standard `job-boards.greenhouse.io` / `job-boards.eu.greenhouse.io` Greenhouse postings; `false` when a Greenhouse posting redirects to a custom company careers site).
- `countryRule`: optional `"confirmed"` or `"unconfirmed"` on jobs matched through a board `locationFilter`, paired with optional `countryRuleTarget` (such as `"VN"`) and `countryRuleConfirmedBy` (`"location"` or `"description"`, set when `"confirmed"`). `"unconfirmed"` causes `cv decide` and autopilot to flag the job for human review (`needsReview: true`).
- `applyUrl`: the external Apply link read from the job's LinkedIn page (an https link off LinkedIn, at most 2,000 characters, with LinkedIn's redirect link unwrapped), or null; discovery and automated apply never open it, while explicit `apply handoff --open` may open a valid `https:` `applyUrl` through the operating system's default browser for the user to submit themselves. Any recognized off-LinkedIn job link here (Greenhouse, Lever, Ashby, ITviec, legacy TopDev, or manual URLs such as TopCV) participates in duplicate, pending, hold, and description-retention protection (never as a verified application route or verified answer alias).
- Description retention: a saved description is deleted 60 days after its job is closed (`closedAt`) or skipped (`skippedAt`, or `descriptionFetchedAt` when `skippedAt` is missing); applied jobs keep theirs, including any linked job whose own id, `alternates` or LinkedIn `applyUrl` overlaps an applied job's expanded keys. The `descriptions/` folder keeps at most 3,000 files, and when more remain the descriptions of closed and skipped jobs go first, then those of the jobs seen longest ago, never `potential` or applied ones; `.txt` files no job points to are deleted.
- `status`: `new`, `potential`, `eligible`, `applied`, `skipped` or `closed`.
- `selectedProfileId`: the profile id set by `job select` when `status` becomes `potential`, cleared to `null` by `job unselect`; `potential` jobs are never closed as unseen.
- `selectedBy`: optional `"autopilot"` or `"manual"` recorded by `job select` (`"autopilot"` during `autopilot shortlist`, `"manual"` otherwise) so ready shortlist capacity counts manual selections separately; cleared by `job unselect` and `job reject`.
- `rejection`: optional `{ id, reason, note, at }` set when `job reject` moves a job to `skipped`, and cleared if `job feedback undo` restores the `skipped` job to `new`.
- `jobCopy`: optional object holding per-job CV copy state for this job only:
  - `planned`: `{ mode, profileId, sourceCvId, sourceTitle, sourceUpdatedAt, descriptionSha256, title, targetCategory, plannedAt, cvId?, baseVersion? }` (`mode` is `"create"` or `"update"`; `"update"` includes `cvId` and `baseVersion`) written by `cv job-copy plan` before creating or updating a copy.
  - `draft`: the `planned` fields plus `{ skills, headline, verdict, note, changes, missing, checkedAt }`, written by `cv job-copy check` once honesty rules pass and cleared if the source CV changes.
  - `current`: `{ cvId, title, version, profileId, sourceCvId, sourceTitle, sourceUpdatedAt, descriptionSha256, review, changes, missing, createdAt, updatedAt?, staleReason }` written by `cv job-copy record` (or restored by `cv job-copy undo`); `version` defaults to `0` on copies created before `version` existed.
    A current copy counts as out of date when `staleReason` is set (`"copy-removed"`, `"source-changed"`, or `"asked"`), when `sourceCvId` no longer matches the profile's source CV, or when the job has a `descriptionSha256` that differs from `current.descriptionSha256`.
  - `previous`: optional snapshot of the previous `current` kept after an in-place update so `cv job-copy undo` can restore its pre-update metadata cleanly.
  - `skip`: `{ cvId, at }` written by `cv job-copy skip` so this job sends the normal CV for that `cvId`.
  - `older`: list of replaced copies (`{ cvId, title, profileId, sourceCvId, sourceTitle }`), kept so `cv job-copy list` and `cv decide` exclusion still know them.
- `cvDecision`: the last `cv decide <jobId>` result for this job, replaced by each decide, by `job select` with a reviewed tailored copy's profile when a `needs-variant`/`needs-variant-confirm` copy reaches 60% on the saved `jobTags` (`action: "use"`, the copy's `cvId` and `profileId`), and by a manual `job select <jobId> --profile <id>` when the user chooses another fitting CV (`>= 60%` on the saved `jobTags` using saved `evaluatedCandidates` evidence when `candidateSource` is `"input"`, setting `choiceBasis: "manual"`, `selectedProfileId`, `needsReview: true`, and `choiceReason`). It saves: `action` (`use`, `needs-variant`, `needs-variant-confirm` or `hold` with `holdKind` and `holdReason`), `cvId` and `profileId` (null unless `use`), `overlapPercent` (the chosen CV's, or null when there was no CV), `jobTags` and `jobTagSource`; `matchedTags`, `matchedSkills`, `matchedRoles`, `missingTags`, `missingSkills`, `mustHaveTags`, `mustHaveGroups`, optional `alternativeGroups` (unambiguous either/or and example skill lists scored as one requirement unit, stored only when non-empty), `missingMustHaves`, `unverifiedRequirements` and `requirements` (normalized evaluation inputs); `genericOnly`, `keywordOnlySkills`, `unverifiedExternalCandidate`, `needsReview`, `reviewReasons` and `fitSummary` (plain structured summary, counts, met/missing/unclear lists and per-requirement evidence); optional multi-CV metadata (`choiceBasis`, `choiceReason`, `choiceUnclear`, and compact `evaluatedCandidates` when `candidateSource` is `"input"` for 2+ candidates); and `candidateSource`, `chosenCandidate`, `profileIds`, `selectedProfileId`, `rulesVersion` (`12`), `fingerprint`, `profilesFingerprint`, `profilesMatchFingerprint`, `jobTitle`, `descriptionSha256` and `decidedAt`. Missing means no decide has run, and `job forget` / `pruneDescriptions` clears description-derived `cvDecision` evidence when removing a description.
  A saved `cvDecision` is treated as stale when `rulesVersion` or `fingerprint` no longer matches the job's title/description or the current profile/CV revision (including profile `name`, `cvTitle`, `description`, `search.keywords`, standard-answer `years`/`skill-years` from `questions.json`, and external candidate title signals); `job select`, `apply prepare`, `apply fill`/`send`, `autopilot shortlist` and `autopilot report` recompute stale decisions automatically, preserving manual choices (`choiceBasis: "manual"`) across PDF-only refreshes while invalidating on profile edits, job changes, or `job unselect`, and preserving verified v3 single-CV external `use` decisions across the v3-to-v4 upgrade when job, profile match fingerprint, and PDF checks hold. `apply record` counts a job as inside a profile's job areas when `action` is `use` with that profile's `cvId` and the decision is still current; `job select` accepts a job with such a current result when it passes the apply CV check (`use` with that profile's `cvId` at 60% or more, and a reviewed copy for a tailored profile) or on manual selection when the chosen profile reaches 60% and passes search rules and tailored-copy review.
- Dedupe: a job key already in the file is the same job.
  A new id whose company, title and location match a stored job, ignoring case, spacing, punctuation and Unicode width, is a duplicate (a LinkedIn repost, or the same job added by hand) when that job was first seen within the last 30 days or has been applied for (`status: "applied"` or listed in `applications.json`) at any age.
  A posting with the same company, title, and normalized description text (`descriptionTextSha256`) across locations also folds into `alternates` (never deleting `applied` or `potential` jobs).
  A duplicate is not stored as its own job: its id, link and verified route metadata go into that job's `alternates`, and an id already listed there stays a duplicate of that job.
  A job with no company or no title is never matched.
- `alternates`: one `{ id, url, firstSeenAt, lastSeenAt }` entry per duplicate of this job (`url` is null for a pasted description), with optional verified route fields (`board`, `region`, and cross-source `easyApply`/`origin`); untrusted `applyUrl` links are never placed in `alternates` as application routes.
- `closedAt`, `closedReason`: set when cv-apply closes a job; `closedReason: "unseen"` means a `new` job that no complete discovery read of its own source had seen, under its own id or an alternate, for 30 days.
  Such a job seen again goes back to `new`; applied jobs are never closed.
  Jobs with no search profile, such as jobs added by hand, are never closed this way.
  For a company job board, closing is decided per board: only a board read completely in a run closes its own unseen jobs.
  Entries written before these fields existed read a missing `alternates` as empty and missing `closedAt` and `closedReason` as null.
- `score`, `bestProfileId`, `gaps` and `hidden` are reserved and not filled yet: new jobs get `null`, `null`, `[]` and `false`.
- Job text is untrusted data and is stored only as data.

## applications.json

Local mirror of applied jobs kept for offline fallback, repost deduplication, account ownership and 30-day unseen-job protection; CVBuilderKit (`https://cvbuilderkit.com/applications`) is the system of record for viewing, editing and deleting applications.

```json
{
  "schemaVersion": 1,
  "sync": {
    "accountEmail": "user@example.com",
    "boundAt": "2026-12-07T09:50:00.000Z"
  },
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
      "localDate": "2026-12-07",
      "submittedAt": "2026-12-07T10:00:00.000Z",
      "mode": "manual",
      "ats": "linkedin",
      "status": "applied",
      "notes": "",
      "accountEmail": "user@example.com",
      "remoteId": "<CVBuilderKit application UUID or null>",
      "syncedAt": "2026-12-07T10:00:05.000Z",
      "statusUpdatedAt": "2026-12-07T10:00:00.000Z",
      "updatedAt": "2026-12-07T10:00:05.000Z"
    }
  ]
}
```

- `sync`: stores `accountEmail` (normalized lowercase email of the user-confirmed CVBuilderKit account) and `boundAt` (UTC timestamp), or is omitted / `null` until bound via `apply account --bind`.
  Switching accounts requires explicit `--switch --confirmed` with `{"account":{"email":"<newEmail>"},"from":"<oldEmail>","to":"<newEmail>"}`, refuses while an apply or browser-apply lock is active, and never relabels existing applications.
- `accountEmail` (per entry): normalized lowercase email of the owning CVBuilderKit account captured when recorded, or `null` for legacy or offline entries written while unbound.
  Existing unowned (`accountEmail: null`) unsynced entries are never guessed automatically and wait until explicitly claimed with `apply reconcile --confirmed`; wrong-owner entries wait until their original owning account is both signed in live AND set as the current bound account (`apply account` shows them under `unsynced.mismatched` with reason `account-mismatch` or `live-mismatch`, and `apply list` shows `holdReason: "account-mismatch"`).
- `jobId`: the canonical `jobs.json` key (also sent as `externalJobKey` to CVBuilderKit by `apply sync` for per-user idempotency); when submitted through a verified alternate route, `routeJobId` records that route's job id (`<source>:<sourceId>`).
- `profileId` / `cvId`: optional local search profile slug and linked CV id: a CVBuilderKit CV id, a local PDF CV id (kept on this computer and left out of the CVBuilderKit payload), or `null` when another PDF or no CV was used.
  When a per-job CV copy was sent or recorded, `basedOnCvId` and `basedOnCvTitle` record the source CV it was made from.
- `source`: local job source (`linkedin`, `greenhouse`, `lever`, `ashby`, `itviec`, `manual`, or legacy `topdev` on existing records); `ats` maps `manual` to `other` for CVBuilderKit. Optional `site` and `siteLabel` are stored locally when `source` is `manual` and the job link matches a recognised portal (TopCV, VietnamWorks, CareerViet, Glints, Cake, ViecLam24h, JobsGO, NodeFlair), while `ats` remains `"other"`.
- `appliedDate`: `YYYY-MM-DD` calendar date, by default today in this computer's time zone; `localDate`: the local calendar day the record was written, used for the daily limits; `submittedAt`, `statusUpdatedAt` and `updatedAt` are UTC timestamps.
- `mode`: `manual` for an application the user sent and recorded with `apply record`; `assisted` (the user typed send) or `auto` (sent in unattended mode after a separate reviewer passed the form, with notes "Submitted by cv-apply on <date> in unattended mode, ...") for one cv-apply sent itself. `apply record` refuses `mode`, `localDate`, `evidence`, `pdfSha256`, `identityKeys`, `accountEmail`, and `boundAt` in its input.
- Applications cv-apply sent also carry `pdfSha256` (the SHA-256 of the CV PDF sent), `identityKeys` (the job ids that count as this job for the duplicate check) and `evidence` (`{ folder, files }` naming its `submissions/` folder and files, or null after `apply forget` or the 180-day clean-up, which also set `evidenceForgottenAt`); their `notes` start "Submitted by cv-apply on <date>".
- `status`: `applied`, `interviewing`, `offer`, `rejected` or `withdrawn` (legacy `submitted` entries are read as `applied`).
- `remoteId` and `syncedAt`: CVBuilderKit's application UUID and sync timestamp set by `apply mark-synced` (which verifies the live account matches `sync.accountEmail` and the entry's `accountEmail`) or by `inbox report` when `outcome` is `"sent"`; `null` while unsynced.
- `inbox`: optional object present on applications recorded from a verified CVBuilderKit job inbox approval (`{ applicationId, attemptId, approvedRevision }` from `apply send` or `{ applicationId, revision, attemptId }` from `apply record` after a guided handoff). When syncing an unsynced entry with `inbox` set, `apply sync <jobId>` emits `report_job_submission` (when `attemptId` is present) or `consume_job_approval_then_report` (when `attemptId` is `null` on a confirmed handoff) instead of `record_job_application`, preserving a single record per job on CVBuilderKit.
- `notes`: plain-text notes up to 4,000 characters; treated as untrusted data.
- `outOfArea` and `warning`: optional fields recorded by `apply record` when the job is outside its profile's areas (recording is not blocked, and the warning is surfaced to the user).

## questions.json

Written only by `question answer`, `question forget`, `question standard set`, `question standard forget` and the `question sync` commands; `apply questions` never writes it.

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
          "source": "manual",
          "draftable": false,
          "savedAt": "2026-12-09T10:00:00.000Z"
        }
      ],
      "createdAt": "2026-12-09T10:00:00.000Z",
      "updatedAt": "2026-12-09T10:00:00.000Z"
    }
  ],
  "standard": [
    { "topic": "work-authorisation", "value": "Yes", "country": "CA", "currency": null, "savedAt": "2026-12-14T10:00:00.000Z" }
  ]
}
```

- `id`: `q-` and the first 12 hex characters of a SHA-256 hash of `normalizedText` (the question text in lower case, with every run of characters other than letters and digits turned into one space), so the same wording on any form is the same question.
- `category` and `sensitive` are kept for display only: cv-apply works them out again from the form's wording every time it reuses an answer, so editing them here changes nothing. Categories are `legal`, `background`, `employer`, `relocation`, `work-authorisation`, `salary`, `eeo`, `notice`, `years`, `link` and `other`; `sensitive` is true for legal, background, work-authorisation, salary, eeo and notice questions.
- `answers`: at most 50 per question; when full, the oldest answer that is not `global` is dropped.
  - `kind`: `text`, `number` (years as the unit), `yes-no`, `single-choice`, `multi-choice` or `checkbox`; `value` is text, a number, one option's exact text, a list of exact option texts, or `true`/`false` for a checkbox.
  - `options`: the option texts of the form the answer was given on; empty for an answer to a dropdown with more than 500 options, which carries `search: true` instead, keeps its options only in the saved form, and is never synced to CVBuilderKit.
  - `scope`: `never` (only for `jobId`), `region` (also for jobs whose location gives the same `region`), `currency` (also for questions whose wording names the same `currency`) or `global` (every job). cv-apply fixes which scopes a question allows: only `never` for legal, background, employer, relocation and other questions and for every multi-line text question; `region` or `never` for work authorisation; `currency` or `never` for salary; `global` or `never` for notice period, years with a skill and profile links; `never`, or `global` only when the user chooses it, for EEO questions.
  - `region`: the job's location in lower case without work-type words such as remote or hybrid, or null when the location names no single place (several places, a wide area such as EMEA or Europe, or only "Remote"), and for a work-authorisation question whose wording names no country also null when the location resolves to more than one country or the job description requires the right to work or live in another country; an answer with a null region is used only for `jobId`.
  - `currency`: `<ISO code>/<year|month|hour>` read from the question's wording, such as `USD/year`, or null when the wording names no single currency and period; an answer with a null currency is used only for `jobId`.
  - `source`: `manual` (the user's own answer, or an earlier answer the user picked unchanged) or `ai-draft` (written by the AI for this job and accepted by the user as written); an answer without it reads as `manual`. `question answer` accepts `ai-draft` only for a `draftable` question, so such an answer is always `never` scope.
  - `draftable`: true when the answer was given to a multi-line free-text question cv-apply lets the AI draft (no rule matched its wording, so not a link, eligibility, pay, legal, background or demographic question, and not in a demographic block). Only such answers are offered as `draftCandidates`; answers saved before this field existed are never offered.
  - `category`: the category cv-apply worked out when the answer was saved, or the page's category for an answer that came from CVBuilderKit; answers saved before answer sync existed have none, and such an answer is sent to CVBuilderKit only when its job's saved form shows it is not a diversity, background-check or legal-consent question. `eeo`, `background` and `legal` answers stay strictly local on this computer.
  - `remote`: present once the answer is synced with CVBuilderKit: `id` (the answer's id there), `updatedAt` (the page's last change time exactly as CVBuilderKit wrote it) and `base` (the answer as both sides last agreed, which tells a change made here from a change made on the page).
    `pushBase` is present only between `question sync` and `question sync record`.
  - A saved answer is reused only when the new form asks the same wording with the same kind of answer, every saved option is still on the form exactly (a checkbox needs the identical option list), its scope is still allowed, and the job, its region or its currency matches as above; an answer given for the same job wins over others.
  - For a `draftable` question with no answer for its job, `apply questions` and `question list --job` list up to 5 earlier draftable answers given for other jobs under `answer.draftCandidates` (most similar wording first, then newest, each with `similarity` from 0 to 1 and the earlier job's `jobTitle` and `company`); they are a starting point the AI rewrites, never filled in as they are.
- `standard`: the user's standard screening answers, saved with `question standard set` before any form is read, at most 100, one per `topic`, `country`, `currency` and `skillKey`, each with `savedAt`: `work-authorisation` and `sponsorship` (`value` `Yes` or `No`, `country` the ISO 3166 two-letter code it is about), `salary` (one-line text `value`, `currency` such as `USD/year`), `notice` (one-line text), `years` (overall years, a number from 0 to 80), `skill-years` (`skill` display name, canonical `skillKey`, `value` a number from 0 to 80, `country: null`, `currency: null`) and `relocation` (`Yes` or `No`); `country` and `currency` are null where the topic takes none.
  A form question gets a standard answer only when no answer saved for that question applies, the question has no description and is not multi-line, its wording uses only words cv-apply knows for that topic with no negation, and the value is valid for the question (a choice question needs that exact option): overall years only for questions about overall years of experience, never years with a skill; `skill-years` only for English or Vietnamese questions that clearly ask for years with that single skill across text, number and unambiguous choice/threshold fields; work authorisation and sponsorship only for the country the question names, or, when it names none, for the job's country, and only when the job's location resolves to that single country and its description does not require the right to work or live in another country, never for questions about the applicant's current location; salary only for expected pay in the same currency and period; relocation only for willingness to relocate with no place named.
  Location, city and country-of-residence questions take the confirmed applicant location instead.
  Such an answer shows `origin` `standard-answer` and `standard` (`topic`, `country`, `currency`, plus `skill` on `skill-years`; topic `location` for the applicant location) in `apply questions`, `question list --job` and the apply plan.
  Standard answers sync both ways with CVBuilderKit (`https://cvbuilderkit.com/application-answers`) using CVBuilderKit onboarding's six `onboarding-*` IDs (`onboarding-work-authorisation`, `onboarding-visa-sponsorship`, `onboarding-salary`, `onboarding-notice-period`, `onboarding-years-experience`, `onboarding-relocation`) and deterministic per-skill IDs (`skill-years-<slug>-<hash8>` with `label: "Years of experience with <Skill>"`, `category: "years"`, `kind: "number"`, `options: []`, `scope: "global"`, `scopeKey: null`): once synced, each carries `remote` (`id`, `updatedAt`, `base`, `scopeKey`, `label`), and `pushBase` transiently between `question sync` and `question sync record`. Expected salaries sync as `kind: "number"` for single amounts or `kind: "text"` with canonical `"<min>-<max>"` for clear ranges (`options: []`, `scope: "currency"`, `scopeKey: "<CODE>/<period>"`), while non-range text notes stay local on this computer; `standard` entries may also carry optional `remoteRefused` (when CVBuilderKit refused a salary range or `skill-years` push) or `remoteBlocked` (when CVBuilderKit holds an incompatible custom record in that slot); a missing `standard` reads as none.
- At most 2000 questions; `question answer` refuses a new question when the bank is full.
- `sync`: `accountEmail` (the lower-case email of the CVBuilderKit account the bank syncs with, set by the first `question sync --bind`), `boundAt`, `lastSyncAt`, `tombstones` (linked answers deleted here with `question forget` or `question standard forget` that may still be on CVBuilderKit, each `{ remoteId, updatedAt, questionId, forgottenAt }`, at most 2000, oldest dropped first), optional `salaryRangeRefusedNoticedAt` (timestamp of the one-time notice when CVBuilderKit refused a salary range), optional `skillYearsRefusedNoticedAt` (timestamp of the one-time notice when CVBuilderKit refused a `skill-years` push), and optional `preservedLocalStandard` (recoverable copies, bounded at 100, of pre-upgrade unlinked local standard values overwritten when CVBuilderKit's differing value won on first pull).
  The next sync deletes a tombstoned answer on CVBuilderKit unless the page changed it after the forget, in which case the page's version comes back here.
  `question sync unbind` empties `sync` and removes every `remote`, `pushBase`, `remoteRefused`, and `remoteBlocked` on both `questions` and `standard`.
  A missing `sync` reads as not linked.
- An older file whose entries have no `answers` list is read with an empty one.

## inbox.json

Lazy-created (mode `0600`) by `inbox push record`, `inbox pull`, `inbox verify`, `inbox claim`, and `inbox report`; missing reads as `{ "schemaVersion": 1, "entries": {} }`.

```json
{
  "schemaVersion": 1,
  "entries": {
    "user@example.com::greenhouse:12345": {
      "accountEmail": "user@example.com",
      "jobId": "greenhouse:12345",
      "externalJobKey": "greenhouse:12345",
      "applicationId": "00000000-0000-4000-8000-000000000001",
      "inboxState": "approved",
      "inboxRevision": "rev-2",
      "cvId": "<CVBuilderKit CV id>",
      "cvVersion": 3,
      "jobUrl": "https://job-boards.greenhouse.io/acme/jobs/12345",
      "selectedAnswerIds": ["onboarding-work-authorisation"],
      "materialHash": "<sha256>",
      "rejectionReason": null,
      "unstoreableForRemote": false,
      "pdfRequiredRevision": null,
      "approvalDrift": null,
      "verifiedApproval": {
        "applicationId": "00000000-0000-4000-8000-000000000001",
        "revision": "rev-2",
        "accountEmail": "user@example.com",
        "jobUrl": "https://job-boards.greenhouse.io/acme/jobs/12345",
        "routeId": "greenhouse:12345",
        "cvId": "<CVBuilderKit CV id>",
        "cvVersion": 3,
        "answerIds": ["onboarding-work-authorisation"],
        "materialHash": "<sha256>",
        "remoteSend": false,
        "unstoreableForRemote": false,
        "verifiedAt": "2026-12-18T10:00:00.000Z"
      },
      "activeClaim": null,
      "lastSyncedAt": "2026-12-18T10:00:00.000Z",
      "updatedAt": "2026-12-18T10:00:00.000Z"
    }
  }
}
```

- `entries`: map keyed by `<accountEmail>::<jobId>` so CVBuilderKit job inbox state is strictly isolated per confirmed account.
- `accountEmail`, `jobId`, `externalJobKey`, `applicationId`: confirmed lowercase account email, canonical `jobs.json` id, the key sent to CVBuilderKit (`externalJobKey`), and CVBuilderKit's job/application id.
- `inboxState`: one of `found`, `prepared`, `approved`, `sending`, `applied`, or `rejected`; `inboxRevision` tracks the remote revision (`expectedRevision` on re-prepare, and `consumeArgs.revision` on claim).
- `cvId`, `cvVersion`, `jobUrl`, `selectedAnswerIds`, `materialHash`: the prepared/verified CV (either the search profile's CV or the job's own copy from `job.jobCopy`), URL, non-sensitive synced answer ids, and canonical SHA-256 material hash checked by `inbox verify` against any drift.
- `rejectionReason`: untrusted plain text from CVBuilderKit when `inboxState` is `rejected` (clamped to 1,000 characters, stored as data only), else `null`; `inbox pull` also moves matching local `new`/`potential` jobs to `skipped`.
- `unstoreableForRemote`: true when the job has a required non-sensitive answer that cannot be stored remotely (such as a non-numeric salary text range or a long `>100`-option dropdown), which keeps `action` at `assisted-send` rather than `remote-send`.
- `pdfRequiredRevision`: the approved `inboxRevision` that was waiting for a generated PDF (set when `inbox verify` returns `needsPdf`, cleared on a new revision or when verified without needing a generated PDF), so another PDF cannot be used for that approval.
- `approvalDrift`: `{ revision, reason }` or `null` (where `reason` is one of `job-copy-changed`, `job-copy-deleted`, `job-copy-replaced`, `job-copy-skipped`, `job-copy-off`, `job-copy-source-changed`, `job-copy-warning-missing`, or `null`). Kept while `inboxState` stays `approved` at the same `revision`, or updated to the new revision across `found` transitions until re-prepared or approved at a new revision; cleared by `needsPdf`, `cv-not-listed`, `cv-pdf-replaced`, or a valid `inbox verify`. Approval identity is the approved `cvId`, so an approved normal CV survives turning per-job CV matching on, and editing the source CV does not end an approved copy's approval; a copy's approval ends when the copy is edited or deleted on CVBuilderKit, replaced or redone, skipped, when the profile's source CV changes, when per-job CV matching is turned off, or when a flagged copy lacks its warning on CVBuilderKit.
- `verifiedApproval`: set by `inbox verify` when the approval passes all exact-material checks, and cleared on drift, rejection, or completion; a missing or old generated PDF also clears it while keeping `inboxState: "approved"` and returning `needsPdf` (`reprepare: false`). `inbox verify` and `inbox claim` refuse to claim a LinkedIn Easy Apply approval while a LinkedIn rest is active (`inbox verify` returns `driftReasons: ["linkedin-rest"]` with no `consumeArgs`, leaving `inboxState: "approved"`, and `inbox claim` throws a `UserError`).
- `activeClaim`: `null` except while `inboxState` is `sending` after `inbox claim`, holding `{ applicationId, attemptId, approvedRevision, sendingRevision, claimedAt }` so definite pre-submit failures (including `apply send` exit 2) can be reported via `report_job_submission(..., outcome: "failed")` and `inbox report`, and unknown outcomes stay in `sending` without resending.
- `lastSyncedAt` and `updatedAt`: UTC timestamps.

## feedback.json

Lazy-created (mode `0600`) by `job reject`, `job feedback undo`, `job feedback clear`, and `job feedback dismiss-suggestion`; missing reads as `{ "schemaVersion": 1, "rejections": [], "dismissedSuggestions": {}, "ignoredInboxRevisions": {}, "clearedAt": null }`.

- `schemaVersion`: `1`.
- `rejections`: bounded at 500 entries (active entries kept when pruning oldest inactive entries). Each local entry has `id` (`rej-<12 hex chars>`), `jobId`, `active` (`true` until undone, superseded by a newer rejection on the same job, or cleared), `source: "local"`, canonical `reason` (`pay`, `location`, `work-type`, `company`, `skills`, `seniority`, `other`, or `null`), untrusted single-line `rawReason` (up to 1,000 chars) and `note` (up to 500 chars), extracted `features` snapshot (`company`, `companyKey`, `location`, `countries`, `workType`, `seniority`, `salary`, `tags`), `rejectedAt`, and `undoneAt` (plus `supersededAt` when replaced).
- `dismissedSuggestions`: map keyed by `<suggestionId>` storing `{ count, dismissedAt }`; suppresses repeating that rule suggestion until more active rejections accumulate (`count` rises above the dismissed count). Cleared by `job feedback clear`.
- `ignoredInboxRevisions`: map keyed by `<accountEmail>::<jobId>::<inboxRevision>` storing the UTC timestamp when `job feedback undo` or `job feedback clear` suppressed a rejected `inbox.json` entry so it does not re-learn unless a new inbox revision rejects it again.
- `clearedAt`: UTC timestamp of the last `job feedback clear`, or `null`.

## forms/

`apply questions` saves each route's application form as `forms/<routeSource>_<routeSourceId>.json` (folder 0700, files 0600, at most 300 files, oldest removed first) with canonical `jobId`, optional `routeJobId` (when `routeJobId` differs from `jobId`), `source`, optional `board` and `region`, `formUrl` (the route's page), `readFrom` (the address actually read), `fetchedAt`, `fields` (questions the bank can answer, each with `questionId`, `fieldKey`, `label`, `description`, `required`, `kind`, `multiline`, `options` and `block`, plus `search: true` on a single-choice dropdown with 501 to 10,000 options, whose full list is kept here, left out of `apply questions` and `question list --job`, and searched with `question options`), `standard` (name, contact, CV and cover-letter fields, filled from the CV later), `onScreenOnly` (questions it cannot list, each with a `reason`) and, for Greenhouse, `page` (the job page Greenhouse names: its `url` and `region`, `us`, `eu`, or null when the page is the company's own careers site).
A form is read only from Greenhouse's public job API (`boards-api.greenhouse.io`) or a Lever apply page (`jobs.lever.co`, `jobs.eu.lever.co`), over HTTPS, after checking robots.txt, following at most 3 redirects that stay on those sites; nothing is posted and no cookie is sent.
Questions that appear only after an earlier answer are not in the saved form.
Greenhouse's voluntary self-identification (demographic) questions are saved as diversity questions with their question number as `fieldKey`, and the consent checkbox Greenhouse shows under them as the required checkbox question `gdpr_demographic_data_consent_given`, worded with Greenhouse's standard text; `apply prepare` refuses a form saved before cv-apply read them until `apply questions` reads it again.
For a Greenhouse route (primary or alternate), `apply questions` also updates that route's `url` and `region` in `jobs.json` to the job board Greenhouse names (`job-boards.greenhouse.io` or `job-boards.eu.greenhouse.io`), and `apply prepare` checks destination alignment against the active route (`board`/`page.region` for Greenhouse, normalized job URL for Lever/Ashby) and refuses mismatches or missing `page` until `apply questions` reads it again.
Greenhouse's privacy consent boxes are saved the same way, worded with Greenhouse's standard text: `gdpr_processing_consent_given` (required) when the job's API says processing consent is required, and `gdpr_retention_consent_given` (optional) when retention consent is; each is a legal consent the user answers for each job, a required box answered no keeps `apply prepare` from being ready, and an optional box left unanswered stays unticked.

## pending.json

Written only by the CLI's apply commands; a missing file reads as empty.

```json
{
  "schemaVersion": 1,
  "pending": [],
  "claims": [],
  "holds": [],
  "tokens": [],
  "limits": {}
}
```

- `pending`: submits cv-apply clicked Send for whose confirmation it has not seen, each with `accountEmail` (the confirmed account pinned at send time), optional `runId` and `lockId` (from the owning apply run and `.apply-lock/owner.json`), the job's details, optional `routeJobId`, `board`, `region` (when sent through an alternate or employer route), `profileId`, `cvId`, optional `basedOnCvId` and `basedOnCvTitle` (when sent with a per-job CV copy), `pdfSha256`, `mode`, `submittedAt`, `localDate`, `utcDate`, `identityKeys`, `planSha256`, `screenSha256`, `aiAnswers` (how many AI-written answers the plan held), `evidence`, optional `inbox` (`{ applicationId, attemptId, approvedRevision }` when sent from a verified CVBuilderKit job inbox approval), and, for an unattended send, `autoReview` (`verdict`, `screenSha256`, `screenshots`, `notes`, `reviewedAt`). They count against their own bucket's daily cap (LinkedIn's limit for a LinkedIn submit, or the other-sites limit for a non-LinkedIn submit), the duplicate check and the 30-day company rule, but they are not in `applications.json`, so they are never synced; `apply pending confirm` turns one into an application while preserving its pinned `accountEmail` (or `null` for legacy pending submits) and `inbox` link, and `apply pending remove` drops it (returning `inboxAction` for `report_job_submission` with `outcome: "failed"` when `inbox` was set).
- `claims`: atomic send claims protecting against concurrent or duplicate sends for the same job or identity keys, each `{ claimId, jobId, identityKeys, runId, lockId, status, claimedAt }` (`status` is `"submitted"` once `beginSubmit` claims the send). A claim stays active while backed by an unconfirmed `pending` submit and is removed when settled by `apply pending confirm`, `apply pending remove`, or `completeSubmit` (or cleared for a matching `runId` on `apply abort`); missing `claims` reads as empty.
- `browserApplies`: applications started in another browser via `apply browser-start` or `apply handoff --open`, each `{ jobId, routeJobId?, route, accountEmail, identityKeys, startedAt, handoff? }` (`jobId` is canonical, `routeJobId` is present when started via an alternate id, `accountEmail` is verified live inside the lock for `apply browser-start` and snapshots `sync.accountEmail` or `null` when unbound for `apply handoff --open`, never relabeled on refresh, `identityKeys` stores all linked duplicate-guard keys, and optional `handoff` stores `{ routeJobId, source, site?, siteLabel?, url, profileId, cvId }` recorded by `apply handoff --open` and consumed by `apply record`).
- `holds`: jobs unattended sending stopped on, each `{ jobId, identityKeys, kind, reason, at }` with `reason` at most 300 characters; `apply prepare --unattended` refuses a held job, also through its identity keys, and only a confirmed send or `apply unattended retry <jobId>` removes it. A missing `holds` reads as empty.
- `tokens`: single-use send tokens, stored only as SHA-256 hashes with the plan and screen hashes they belong to plus optional `lockId` and `runId` (matching `.apply-lock/owner.json`), valid for 15 minutes; used, voided and expired entries more than a day old are dropped when the next token is issued.
- `.apply-lock/owner.json`: written atomically (mode `0600`) inside `.apply-lock/` (mode `0700`) while an application is in progress, holding `jobId`, `lockId` (`lock-<16 hex chars>`), optional `runId`, `takenAt`, and `pid`; `apply fill`, `apply review`, `apply send`, and `apply abort` check `runId`/`lockId` ownership before acting so another run's Exit 2 conflict leaves the owning run's session untouched.
- `limits`: the pacing and stop state. `pacing` holds `lastSubmitAt` and `nextAt` (4 to 9 minutes between two submits on the same site, 2 minutes across sites); `pausedLocalDate` is set after two failed or unconfirmed submits in a row and stops all applying for that local day; `sitePauses` (`{ "<site>": { "localDate", "kind", "at" } }`) stops only that blocked non-LinkedIn site (such as `itviec`, `greenhouse`, `lever`, or `ashby` after a `limit`, `speed`, `unusual-activity`, `captcha`, `verification`, `restriction`, or `automation-warning` block) for the rest of that local calendar day without stopping other sites; `streaks` counts those failures. `linkedin` (`limitNoticeAt`, `pausedUtcDate`, `rest`, `lastDiscoveryAt`, `dailyPageLoads`) holds the LinkedIn limits the code enforces per UTC day: 4 a day (no ramp), halved for 7 days after a limit notice, only between 09:00 and 19:00 local time, and paused for the UTC day after any LinkedIn notice or two LinkedIn stops in a row. `limits.linkedin.rest` (`kind`, `state`, `detail`, `reason`, `startedAt`, `until`, `streak`, `sourceCommand`, `resumedAt`, `resumedReason`, `clearedAt`, `clearedReason`) records shared LinkedIn rest windows: 30 minutes doubling up to 24 hours for `network-unreachable`, or 24 hours doubling up to 14 days for `linkedin-refused` (an active refusal rest is never shortened or overwritten by a network drop). `limits.linkedin.lastDiscoveryAt` enforces the 2-hour minimum gap between LinkedIn discovery runs, and `limits.linkedin.dailyPageLoads` (`{ utcDate, count }`) tracks the shared 30/UTC-day cautious LinkedIn page-load limit across discovery, job-page reading, and Easy Apply.

## submissions/

`apply prepare` writes `submissions/<canonicalSource>_<canonicalId>/plan.json` (folder 0700, files 0600): the canonical job, `accountEmail` (snapshot of the bound account at prepare time, or `null` if unbound), the chosen `route` (`id`, `source`, `url`, `board`, `region`) and optional `routePinned` (true when `--route` was passed), optional `inboxApproval` (when prepared with `--inbox-approved` or `--inbox-remote`, snapshotting `{ applicationId, revision, accountEmail, jobUrl, routeId, cvId, cvVersion, answerIds, materialHash, remoteSend, unstoreableForRemote, verifiedAt }`), the profile and CV, the `cv decide` snapshot (including `fingerprint`, `rulesVersion`, `matchedSkills`, `missingSkills`, `missingMustHaves`, `unverifiedRequirements`, `genericOnly`, `needsReview`, `reviewReasons`, optional `choiceReason` and `fitSummary`), the CV PDF (its file, name, page count and SHA-256), the confirmed applicant details, every field with its `value` and `origin` (`applicant`, `question-bank` with its `savedAt`, `ai-draft` for an AI-written answer from the question bank with its `savedAt`, `draftable` and the question's `description`, `eeo-decline` for a required diversity (EEO) question with no saved answer that gets the form's own decline option such as "I don't wish to answer", `cv-pdf` or `left-empty`), `missing`, `onScreenOnly`, `identityKeys`, every gate with its `reason`, `ready` and `mode` (`"assisted"`, or `"auto"` with `--unattended` or `--inbox-remote`, which also adds the `unattended` gate). `apply fill` and `apply send` reject the plan if the CV match, bound account, or verified inbox approval changed since `apply prepare`.
`apply fill` and `apply review` add `review-1.png`, `review-2.png` and so on, screenshots that together cover the whole filled form from top to bottom (a stop keeps one, `review-1.png`); a recorded submit can add `confirmation.png` and `confirmation.txt` (at most 4,000 characters), and an unattended send adds `auto-review.json`, the reviewer's verdict.
Each Greenhouse, Lever or Ashby `apply fill` also replaces `fill-trace.json`: `jobId`, `startedAt`, `outcome` (`review`, `stopped` or `error`), `kind`, and `calls`, the newest 2,000 browser calls in order (`dropped` counts older ones and sets `truncated`), each with its timing, its target selector, the page address without its query, what a form read found (counts and up to 20 menu option ids) and what a target check found (how many elements matched, and the refusal); typed text, chosen options, the CV file path and this folder's path are never written to it.
These files hold personal data (contact details and answers such as salary or visa) and are never uploaded.
`apply forget <jobId>` deletes one folder; otherwise a folder is deleted 180 days after its application's last status change (`statusUpdatedAt`, else `submittedAt`), or for a job never applied to 180 days after its `plan.json` was written, never while that application is in progress or pending. The clean-up runs during `apply prepare` and when a submit is recorded.

## handoff/

`apply handoff` stages a clean upload-ready copy of the verified CV PDF under `handoff/<source>_<sourceId>/<First>_<Last>_<Profile>_CV.pdf` (directory `0700`, PDF `0600`), using an ASCII-folded filename (`đ` -> `d`, diacritics stripped) capped at 5 MB.
`apply record` and `apply browser-abort` delete that temporary folder immediately; cleanup errors are isolated from persistence so locked or inaccessible files surface a `cleanupWarning` without aborting recording.
Staged handoff folders older than 7 days (unless held by an active `.apply-lock/`) are pruned automatically by `prepareHandoff`, `prepareApply`, and `pruneSubmissions`, separate from unresolved `browserApplies` submission markers.

## runs/

Each run writes `<UTC timestamp>.json` with the counts and outcomes, and `<UTC timestamp>.md` with the same summary in plain sentences.
`discover detail ingest` later rewrites both files of a Claude in Chrome run once, in place, to add its LinkedIn job page counts.
Each summary lists every job source the run read under `sources`, with its status (`ok`, `blocked`, `skipped` or `error`) and its counts; `references/discovery.md`, section "Run summary", lists every field.
Unrecognised ITviec pages can also save bounded link evidence under `runs/fallback/<run>-<source>-<n>.json` for a grounded skill reading.
`autopilot shortlist` also persists each shortlist run to `runs/shortlist/<runId>.json` (folder mode `0700`, file mode `0600`, newest 50 kept), storing `schemaVersion`, `kind: "shortlist-run"`, `runId`, `runFile`, `at`, `target`, `room`, `queueBefore`, `readyBefore`, `queueBreakdown` (`total`, `ready`, `manual`, `held`, `blocked`), `decided`, `selectedCount`, `selected`, `excludedCount`, `excluded` (bounded at 100 entries with `jobId`, `title`, `company`, `reason`, `detail`), `skipped`, `needsVariant`, `needsReview`, `noDescription`, and `refusals` for `autopilot report` (`lastShortlist` and `shortlistRuns`).
Attended ITviec reading also persists each stopped-after-evidence or `details-dropped` run to `runs/itviec-reader/<runId>.json` (folder mode `0700`, file mode `0600`, newest 50 kept), storing addresses and counts only (`schemaVersion`, `kind: "itviec-reader-run"`, `runId`, `runFile`, `at`, `mode`, `outcome`, `failedCheck`, `opened`, `deniedNavigations`, `reportedDetails`, `droppedDetails`, and `counts`).
