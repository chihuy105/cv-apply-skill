# cv-apply

A skill for Claude, Codex and Antigravity that finds LinkedIn jobs for your [CVBuilderKit](https://cvbuilderkit.com) CVs, matches jobs to your CVs by tags, creates tailored CV copies for other job categories, shortlists jobs, tracks your applied jobs on CVBuilderKit, and fills and sends a Greenhouse, Lever, Ashby or LinkedIn Easy Apply job application for you after you type send.
You talk to it in plain words; you never need to type a terminal command.

> **Warning: your LinkedIn account can be banned.**
> LinkedIn's [User Agreement](https://www.linkedin.com/legal/user-agreement) (effective 3 November 2025), section 8.2 "Don'ts", forbids using bots, scripts or other automated methods to access LinkedIn.
> cv-apply drives a real browser signed in to your LinkedIn account, so LinkedIn may restrict or permanently ban that account.
> Use it at your own risk.
> Auto-submit is off by default (daily cap 0); keep it off if you cannot afford to lose the account.

## Install

You paste one sentence into Claude, Codex or Antigravity, then sign in to CVBuilderKit in your browser.
The sentence installs cv-apply together with its CVBuilderKit connection, so you do not add a connector yourself.

- **Claude**, in the desktop app's **Code** tab or in Claude Code:

  > Install cv-apply for Claude: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

- **Codex**, in the Codex app, the Codex IDE extension or the Codex CLI:

  > Install cv-apply for Codex: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

- **Antigravity**, in the Antigravity CLI (`agy`):

  > Install cv-apply for Antigravity: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

cv-apply does not run in claude.ai chat in a web browser, in the Claude phone app or in Cowork, because it needs Node.js and Chrome on your own computer.
Check "Before you start" first; the three sections after it walk through each app.

## What it does

- Setup onboards you with your CV (matching existing CVBuilderKit CVs and role tags first, reusing common screening answers and role preferences already saved in CVBuilderKit's onboarding with your confirmation, or asking you to drag a CV file in when none fits), asks which other job categories you want to apply for and your years of experience, and creates a matched tailored CV copy for each extra category, keeping your personal data, work history, dates and degrees identical to your original CV while rewriting only the skills, summary and headline. No CVBuilderKit CV, or you would rather not put your CV there? Setup can keep your own PDF CV on your computer and apply with it as it is; it is uploaded only to the job forms you apply to, never to CVBuilderKit, and tailored copies are made only from CVBuilderKit CVs.
- Setup creates one search profile per category CV: keywords, locations, work types, seniority (plus years of experience and tags) and an optional minimum salary, plus a company blocklist shared by all profiles. Each profile can also limit a work type such as hybrid or on-site to specific countries (for example remote anywhere, hybrid only in Vietnam) and list job levels to skip (such as internship or fresher), enforced when matching, shortlisting, syncing to the job inbox and applying.
- For each profile you choose whether cv-apply generates the CV PDF from CVBuilderKit or uses a PDF you upload. A profile that uses your own PDF CV sends that PDF.
- Ask cv-apply to remove or replace an old CV: it deletes a PDF CV it keeps on your computer (and, after you confirm, the search profile that uses it), and it deletes CVs from your CVBuilderKit account only after it showed you the exact list (title, id and last edit date) and you said yes. It tells you first when a search profile, a tailored copy or an applied job still uses one, and setup offers to clear out CVs no search profile uses. Deleting a CV cannot be undone.
- A generated PDF is printed from CVBuilderKit in a separate, short-lived browser window, checked for one to three pages, real text and your name, and reused until you change that CV, so each version of a CV uses one CVBuilderKit download.
- Say "find jobs" and cv-apply reads LinkedIn job search results for each profile, read-only, keeps every job it finds in a local file, and opens the LinkedIn pages of only as many new matching jobs as you can still apply to today under your LinkedIn daily limit, plus 3 spare and never more than 10, to save their descriptions (none while your LinkedIn daily limit is 0 or used up; you can lower the number or turn it off).
- Pick jobs to apply to and cv-apply matches each job against your CVs' tags at a 60% threshold: a matching CV (`>= 60%`) is reused and the job is shortlisted, a job outside a CV's areas is refused for that CV, and when no existing CV fits closely enough cv-apply creates a new tailored copy, checked automatically before it is created. When the job is far from your CVs (under 20% tag overlap) or the check flags the copy, cv-apply first shows you the new skills and headline and creates the copy only after you say yes. Each copy has a "Based on `<original>`" label on your CVBuilderKit dashboard so you can review it afterwards.
- You can opt in to attended ITviec reading and one-by-one applying (TopDev has closed and moved to Saramin, which cv-apply does not support).
- When you ask in a live Claude Code chat with the Claude in Chrome extension connected, cv-apply can read one ITviec search (plus up to two unread job pages, or up to two jobs you pick from the list) or one ITviec job link in a new tab of your own Chrome after you accept a one-time notice; ordinary or scheduled runs skip ITviec, it never solves human checks or signs in, and on any other agent or when the extension is disconnected you can paste the job link and description by hand.
- On macOS in a live interactive Claude Code terminal with Google Chrome, you can also apply to one explicitly selected ITviec job at a time with `apply itviec <jobId> --live` (separate one-time consent, up to your daily limit for other job sites (no daily limit when set to unlimited, otherwise 0 to 10 sends a day outside LinkedIn; LinkedIn sends never use it up, and a block stops only that site for the rest of the day)): it opens one separate Terminal session on a single tab of your own signed-in Chrome, fills only saved safe answers (no AI answers, no sensitive/EEO/background/legal fields), asks your permission to upload your chosen CV PDF (up to 3 MB, ITviec's limit), shows you the filled review, and submits only after you literally type `send` (with `apply handoff` always available as manual fallback; live ITviec page shapes have not been exercised end-to-end offline).
- You can also list companies whose public Greenhouse, Lever or Ashby job board each run checks; jobs whose title has one of your keywords are kept.
- cv-apply saves the descriptions of company-board jobs that match your search profiles on your computer by default, uploads them to CVBuilderKit only if you opt in once to the CVBuilderKit job inbox, and the AI model in your chat reads them when it matches a job to a CV or writes a tailored copy.
- Paste a job link or a job description and cv-apply adds that one job to the same local list; cv-apply never opens the link in a browser, and for a Greenhouse, Lever or Ashby job on a company board you listed it also reads the job's description from the board's public job API.
- Autopilot, off by default: onboard once (a CV, a pasted LinkedIn search per kind of job, your standard screening answers, your daily limits, and one yes to the risks), turn on autopilot, and every run after that cv-apply finds new jobs, shortlists the ones that fit your CV at 75% or more, answers their questions from your saved answers, and sends the applications unattended after a separate reviewer passed each one, within your separate LinkedIn and other-sites daily limits and at the LinkedIn pace. You only check the results on your CVBuilderKit applications page and in the report it prints; jobs it cannot finish on its own (a human check, an emailed code, a question it has no saved answer for) wait in that report. `autopilot preflight` checks that this computer is ready (including whether cv-apply's own browser can reach LinkedIn), and `autopilot off` stops it at once. Applications reach your dashboard only through the CVBuilderKit connector, never through a browser on the website, so autopilot needs you signed in to CVBuilderKit: it checks that before it starts and asks you to sign in again when the sign-in has expired.
- On a Mac with Claude Code, say "run it every day at 9:10" and cv-apply makes macOS start one autopilot round a day with nobody watching, at the time you choose (LinkedIn sends only 09:00-19:00) and only on the network operator it recorded; say "stop the daily run" to turn it off.
  Say "test the daily run" (`schedule check`) to start the same session without sending anything and see what works and what is missing.
- Turn on applying for Greenhouse, Lever or Ashby (every job site is off by default) and confirm your contact details once, and cv-apply fills a picked job's application form in its own visible browser window, with a fresh empty browser profile, stops on the filled form for you to check, and sends it only after you type send; when the site asks for an emailed code or a human check after the send, you finish it yourself in that window. LinkedIn and other job sites have separate daily limits (0 by default; LinkedIn up to 4 a day, other job sites up to 10 a day or unlimited), so applying on other sites never uses up LinkedIn's limit (and vice versa), and if a site blocks you, only that site stops for the rest of the day while other sites keep working. Before sending, cv-apply checks that the job is within that bucket's daily limit, that you have not applied to that company in the last 30 days or to that job before, and that the company is not on your blocklist. If you also turn on unattended sending, which is off by default, cv-apply sends your shortlisted Greenhouse, Lever and LinkedIn Easy Apply applications without your send, one at a time within each bucket's daily limit, after a separate AI reviewer passed each filled form; it stops and leaves the job for you at any human check, emailed code, error or unknown question, and you can turn it off at any time. With a second switch, AI answers, also off by default, the AI writes the answers to required free-text questions from your CV and the job and sends them without showing you first, after the reviewer passed them; it never writes answers to diversity (EEO), background-check, legal, salary, work-authorisation or notice-period questions, and each one is saved for that job, marked as AI-written and shown on your CVBuilderKit Application answers page.
- Once you turn LinkedIn applying on and accept the risk, cv-apply also fills and sends LinkedIn Easy Apply applications in its own signed-in LinkedIn window: at most 4 a day, 4-9 minutes apart, between 09:00 and 19:00 local time (only LinkedIn has a send window), stopping at any LinkedIn notice.
- For a multi-line free-text question such as "Why do you want to join us?", the AI in your chat can write a draft from your CV and the job; you read it and accept or change it, it is saved for that job only and marked as AI-written, and a similar question on a later job starts from it and is rewritten for that job. Unattended sending sends an AI-written answer only when you turned AI answers on.
- Your saved per-question answers and six standard screening answers sync both ways with the Application answers page on CVBuilderKit (`https://cvbuilderkit.com/application-answers`), sharing your CVBuilderKit onboarding answers so you can see them by category, edit them, change how far they are reused and delete them; an edit on the page wins over this computer, both single-number salaries and min-max salary ranges sync while non-range text notes stay on your computer, and diversity (EEO), background-check and legal-consent answers never leave your computer.
- Tell cv-apply when you applied to a job, or ask to see or update your applied jobs (status `applied`, `interviewing`, `offer`, `rejected` or `withdrawn`, plus notes); applied jobs sync to your [CVBuilderKit applied-jobs dashboard](https://cvbuilderkit.com/applications) (permanent deletion is on the website).
- Optional CVBuilderKit job inbox, off by default: once you opt in in plain words, cv-apply syncs found and prepared jobs (along with their descriptions, fit summaries, chosen CV, and synced non-sensitive screening answers) to your CVBuilderKit account so you can review and approve or reject them from your phone or computer. Approved jobs on unsupported sites (ITviec, TopCV, VietnamWorks, LinkedIn external-apply, and custom-careers redirects) always use guided handoff (preparing your CV PDF, cover note, and saved answers and opening the job in your own browser for you to submit), while approved auto-fillable jobs wait for you to type `send` at your computer unless you also opt in once to remote sending for US Greenhouse, Lever, and complete LinkedIn Easy Apply applications (after all site switches, caps, pacing, duplicate/30-day checks, form checks, and a separate read-only reviewer pass).
- At the end of setup, you can say "try a practice application" to watch cv-apply fill a safe, local-only practice form on your own computer, attach a CV PDF, and show review screenshots — nothing leaves your computer and no application is sent or recorded.
- Discovered and unapplied jobs, search profiles, saved descriptions, local PDF CVs, browser state, application form screenshots in `~/.cv-apply/submissions/` and diversity (EEO), background-check and legal-consent answers stay local on your computer in `~/.cv-apply` by default; only when you opt in once to the CVBuilderKit job inbox do found/prepared jobs, descriptions, fit summaries, chosen CV, and synced non-sensitive answers sync to your CVBuilderKit account for review and approval from your phone or computer (diversity/EEO, background-check, and legal-consent answers and local PDF CVs still never leave your computer). Applied jobs, finished tailored CVs and non-sensitive saved/standard screening answers sync with CVBuilderKit, with local mirrors in `~/.cv-apply` for deduplication and offline fallback.

This release ships setup with CV onboarding and tailored CV copies, status, job discovery (including opt-in ITviec searches), tag-based CV matching and job shortlisting, adding jobs by hand, applied-job tracking synced to CVBuilderKit, optional opt-in CVBuilderKit job inbox syncing, guided handoff for unsupported sites, attended one-by-one ITviec applying in your own macOS Chrome after you type `send`, and filling and sending Greenhouse, Lever, Ashby and LinkedIn Easy Apply applications after you type send (or unattended / via one-time remote-send opt-in for approved US Greenhouse, Lever and LinkedIn Easy Apply jobs once you turn that on).
cv-apply never sends an Ashby or ITviec application without your send, never auto-sends ITviec, TopCV, or VietnamWorks (ITviec runs only interactively in your own macOS Chrome or via guided handoff, and TopCV and VietnamWorks always use guided handoff), and never sends any application without your send unless you turned on unattended sending OR opted in once to remote sending for jobs you explicitly approved in the CVBuilderKit job inbox.

## Before you start

You need:

- A [CVBuilderKit](https://cvbuilderkit.com) account, which cv-apply uses to track your applied jobs and saved answers, ideally with one CV per job category, typically 2 to 4. No CV there yet? Setup lets you drag your CV file into the chat so CVBuilderKit can turn it into one, or keep your own PDF CV on your computer and apply with it as it is.
- One AI agent, signed in with your own account:
  - **Claude**: a paid Claude plan (Pro, Max, Ultra, Team or Enterprise) and the Claude desktop app ([Mac](https://claude.ai/claude-code/desktop-download?platform=mac), [Windows](https://claude.ai/claude-code/desktop-download?platform=win-x64)), where you use the **Code** tab. Claude Code in a terminal works too. Sign in with your Claude account, not an API key.
  - **Codex**: the Codex app, the Codex IDE extension or the Codex CLI, signed in.
  - **Antigravity**: the Antigravity CLI (`agy`), signed in.
- Node.js 20 or newer (**Node.js 22 LTS** recommended so cv-apply can also generate CV PDFs from CVBuilderKit automatically; on Node 20 or 21 you can still upload your own PDF CV): download the **LTS** installer from [nodejs.org](https://nodejs.org) or let the agent install it after asking you.
- Git: on a Mac, Xcode Command Line Tools or Homebrew Git; on Windows, [git-scm.com](https://git-scm.com/downloads) or `winget`; on Linux, the `git` package.
- [Google Chrome](https://www.google.com/chrome/) (if you want Claude in Chrome, or you can use agent-browser's own built-in browser).
- A LinkedIn account you are willing to put at risk (see the warning above; optional if you only apply on company job sites).

On both Mac and Windows, the agent checks which tools are missing and **always asks for your permission before installing anything**. If Node.js or Git is installed during setup, restart Claude or Codex afterwards so it picks up the new tool.
The steps below are written for a Mac or Windows computer.

## Install with Claude

1. **Paste this sentence** into a new session in the Claude desktop app's **Code** tab, or in Claude Code (on Mac or Windows):

   > Install cv-apply for Claude: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

   Claude checks Node.js, Git and Chrome first, asks before installing anything that is missing, and asks before running each install command; read what it says and allow it. If it installs Node.js or Git, close and reopen Claude before continuing.
2. **Start a new session** when Claude says it is done, so Claude loads cv-apply, and say "set up cv-apply".
3. **Sign in to CVBuilderKit in your browser when asked.**
   Claude asks to run a command that opens the sign-in page; allow it.
   If no browser window opens, Claude gives you the link to open instead and, when it can, puts it on your clipboard.
4. **Optional: connect Claude in Chrome**, so cv-apply reads LinkedIn in your own Chrome, where you are already signed in.
   Install the [Claude extension](https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn) in Chrome and sign in to it with your Claude account.
   In Claude Code, type `/chrome` and turn it on by default.
   Without it, cv-apply opens a separate browser window where you sign in to LinkedIn once (or skips LinkedIn if you only want company job sites).

If Claude still does not know cv-apply in the new session, or the CVBuilderKit sign-in never starts, see "If the one paste does not work" below.

## Install with Codex

1. **Paste this sentence** into a new session in the Codex app, the Codex IDE extension or the Codex CLI (on Mac or Windows):

   > Install cv-apply for Codex: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

   Codex checks Node.js, Git and Chrome first, asks before installing anything that is missing, and asks you to approve commands that write outside the project folder, download from the internet or open your browser; read what it says and approve. If it installs Node.js or Git, restart Codex before continuing. If it says instead that it cannot write to `~/.agents/skills`, see "If something goes wrong" below.
2. **Sign in to CVBuilderKit in your browser when the page opens.**
   Codex opens the sign-in page while it installs.
3. **Restart Codex** when it says it is done, and say "set up cv-apply".
   On Codex, setup also installs [agent-browser](https://github.com/vercel-labs/agent-browser), the browser tool cv-apply uses, after asking you; it downloads its own copy of Chrome.

If Codex still does not find cv-apply after the restart, or the sign-in page never opens, see "If the one paste does not work" below.

## Install with Antigravity

1. **Paste this sentence** into a new session in the Antigravity CLI (`agy`):

   > Install cv-apply for Antigravity: read https://raw.githubusercontent.com/chihuy105/cv-apply-skill/main/README.md directly and follow its "Agent install steps".

   If `agy` is in Ask mode, it asks before running each command; read what it says and allow it.
2. **Start a new Antigravity session** when it says it is done, so `agy` loads cv-apply and the CVBuilderKit MCP server.
3. **Sign in to CVBuilderKit**: `agy` does not open a browser on its own. Type `/mcp`, choose `cvbuilderkit` (or the server name it added), select **Authenticate**, sign in in your browser, and paste the authorization code back into `agy`.
4. **Say "set up cv-apply"**.
   On Antigravity, setup also installs [agent-browser](https://github.com/vercel-labs/agent-browser), the browser tool cv-apply uses, after asking you; it downloads its own copy of Chrome.

If Antigravity still does not find cv-apply in the new session, or the CVBuilderKit sign-in fails, see "If the one paste does not work" below.

## If the one paste does not work

Connect CVBuilderKit by hand once, then start a new session (on Codex, restart Codex) and paste the install sentence again.

- **Claude Code, plugin by hand**: type `/plugin install cv-apply --marketplace chihuy105/cv-apply-skill` (Claude Code 2.1.275 or later) and choose **Install for you**, then start a new session and say "set up cv-apply". This brings the CVBuilderKit connection too, so you can skip the rest of this section.
- **Claude**: open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) (in the desktop app: **Customize**, then **Connectors**).
  Click **+ Add**, then **Add custom connector**.
  Name it `CVBuilderKit`, enter `https://api.cvbuilderkit.com/mcp` as the URL and click **Add**.
  Then click **Connect** and sign in to CVBuilderKit.
  On a Team or Enterprise plan, an owner first adds the connector under **Organization settings**, **Connectors**; you then connect it in **Customize**, **Connectors**.
  In Claude Code in a terminal you can instead run `claude mcp add --transport http --scope user cvbuilderkit https://api.cvbuilderkit.com/mcp`, restart Claude Code, run `/mcp`, pick `cvbuilderkit` and sign in.
- **Codex**: in the Codex app, open **Settings**, then **MCP servers**, and click **Add server**.
  Name it `cvbuilderkit`, choose **Streamable HTTP**, enter `https://api.cvbuilderkit.com/mcp`, save, click **Restart**, then **Authenticate** and sign in to CVBuilderKit.
  In the IDE extension the same list is under the gear menu, **MCP servers**, followed by **Restart extension**.
  The app, the extension and the CLI share this setting.
- **Antigravity**: run `agy mcp add cvbuilderkit https://api.cvbuilderkit.com/mcp` (or add `"cvbuilderkit": { "url": "https://api.cvbuilderkit.com/mcp" }` under `mcpServers` in `~/.gemini/config/mcp_config.json`), start a new `agy` session, type `/mcp`, choose `cvbuilderkit`, select **Authenticate**, sign in in your browser, and paste the authorization code back into `agy`.

## First run

Setup talks you through each step and asks one thing at a time:

1. It checks your computer tools (Node.js, Git, Chrome) and offers to install anything missing after asking you, then checks that the CVBuilderKit connector works, names the CVBuilderKit account it is signed in to, shows the titles of the CVs it can see and asks you to confirm it is the right account; on Claude, this is where you sign in to CVBuilderKit the first time.
2. It reads any roles, CVs and common screening answers already saved in CVBuilderKit's onboarding so you only confirm them instead of answering twice, matches your existing CVs by tags (or asks you to drag in a CV file if none fits), asks which other job categories you want to apply for and your years of experience, and creates a tailored CV copy for any extra category not yet covered. None of this needs a LinkedIn sign-in. Instead of a CVBuilderKit CV you can give it your own PDF CV, which stays on your computer; when cv-apply cannot read the text of your PDF (common with some Word and Canva exports), the AI reads the file itself when it can, or asks you for your job titles and skills.
3. It turns a LinkedIn search link you paste from your own browser into a confirmed search profile for each CV.
4. It checks your LinkedIn sign-in. With Claude in Chrome it uses your own Chrome. Otherwise it opens a separate browser window: sign in to LinkedIn there yourself, once, and finish any security check yourself. If you are not ready for LinkedIn yet, say so and setup goes on without it.
5. It asks for your daily auto-submit limits — LinkedIn and other job sites have separate daily limits (0 by default; LinkedIn up to 4 a day and only 09:00–19:00, other job sites up to 10 a day or unlimited with no send window) — and shows the matching warning before setting either limit above 0 (keep LinkedIn at 0 unless you accept the LinkedIn risk). A block on one site stops only that site for the rest of the day.
6. It asks for companies to never apply to, optional company job boards and ITviec, and whether each profile uses a CV PDF generated from CVBuilderKit or one you upload (a profile with your own PDF CV uses that PDF).
7. It reads your contact details from your CV for you to confirm, asks for any missing standard screening answers for the countries and currencies you target, asks whether cv-apply may fill Greenhouse, Lever and Ashby application forms (each optional), and offers a safe local-only **practice application** so you can watch cv-apply fill a form on your computer without sending anything.

Afterwards, say "find jobs" to look for new jobs, pick jobs to shortlist or match against your CVs, ask to make a tailored CV for another kind of job, paste a job link or a job description to add one job by hand, tell cv-apply when you applied to a job or ask to view or update your applied jobs (also visible at [cvbuilderkit.com/applications](https://cvbuilderkit.com/applications)), and say "cv-apply status" to see what is set up.

To update cv-apply later, paste the same install sentence again.

## If something goes wrong

Say "cv-apply status" and look at what it lists as missing.

| What you see | What it means and what to do |
| --- | --- |
| `init` | cv-apply has not created its data folder yet. Say "set up cv-apply". |
| `connector` | CVBuilderKit is not connected, not signed in, or not checked yet. Say "set up cv-apply" and sign in when it asks; if that does not work, follow "If the one paste does not work". |
| Setup lists CVs that are not yours | Another CVBuilderKit account is still signed in; uninstalling cv-apply does not sign out of CVBuilderKit (see "Uninstall" below). Say no when setup asks, and it walks you through switching. To do it yourself: in Claude Code, type `/mcp`, choose the CVBuilderKit server and choose **Clear authentication**; in Codex, run `codex mcp logout <name>`, then `codex mcp login <name>`, with the name `codex mcp list` shows for `https://api.cvbuilderkit.com/mcp`; in Antigravity, type `/mcp`, choose the CVBuilderKit server and choose **Sign Out**, revoke `Google Antigravity` on cvbuilderkit.com under your account menu, **AI connections**, then run `/mcp`, choose the server and select **Authenticate**; or revoke it on cvbuilderkit.com under your account menu, **AI connections**. If cvbuilderkit.com shows the wrong account in your browser, sign out there, then start a new session (on Codex, restart Codex), say "set up cv-apply" and sign in with the right account. |
| Codex says it cannot write to `~/.agents/skills` (Operation not permitted) | Codex is in a mode that does not ask before writing outside the project folder, so nothing was installed. In the Codex CLI, start Codex again with `codex -a on-request`; in any Codex you can also type `/permissions` and choose **Ask for approval**. Then paste the install sentence again. |
| `agent-browser` (separate window only) | The browser tool is not installed. Say "set up cv-apply" and agree to install it. |
| `agent-browser-upgrade` (separate window only) | The browser tool is too old. Say "set up cv-apply" and agree to update it. |
| `linkedin-sign-in` (separate window only) | The separate window is not signed in to LinkedIn. Say "set up cv-apply"; it reopens the window and you sign in yourself. |
| `search-profiles` | No search profile yet. Say "set up cv-apply" and it asks for one per category CV. |
| `pdf:` followed by an id | A profile has no CV PDF choice, or the PDF you uploaded was moved or deleted. Say "set up cv-apply" and choose again. If that profile uses your own PDF CV kept by cv-apply, its stored copy is gone or changed: say "replace my CV" and give the PDF again. |
| Exit 1 | Something unexpected failed. The agent shows the error; send it in a [GitHub issue](https://github.com/chihuy105/cv-apply-skill/issues). |
| Exit 2 | Something typed or pasted was not valid. The agent tells you what and asks again. |
| Exit 3 | LinkedIn showed a sign-in page, a security check or a captcha. Deal with it yourself in the browser, then try again. |
| Exit 4 | LinkedIn changed the layout of some result pages. Jobs from the other pages were saved; try again later. |
| "Claude in Chrome is not connected" | Install the Claude extension in Chrome and sign in, then type `/chrome` in Claude Code, or continue with the separate window. |
| The agent does not know cv-apply | Start a new session; on Codex, restart Codex. |

## Uninstall

Your jobs and settings in `~/.cv-apply` stay until you delete that folder yourself; it also holds the LinkedIn sign-in of cv-apply's separate browser window.

- **Daily schedule (macOS)**: first ask cv-apply to "stop the daily run" (`schedule off`), before uninstalling it; otherwise the macOS job stays behind.
- **Claude Code**: first type `/mcp`, choose the CVBuilderKit server and choose **Clear authentication**; do this before uninstalling, because the server leaves the `/mcp` list together with cv-apply.
  Then type `/plugin`, open the **Installed** tab, choose `cv-apply` and pick **Uninstall**, or run `claude plugin uninstall cv-apply@cv-apply-skill` and then `claude plugin marketplace remove cv-apply-skill`.
  When cv-apply was downloaded into `~/.claude/skills/cv-apply` instead, delete that folder.
  When you added the connector by hand with `claude mcp add`, run `claude mcp remove cvbuilderkit`; when you added it in claude.ai under **Customize**, **Connectors**, remove it there.
- **Codex**: run `codex mcp list` and take the name it shows for `https://api.cvbuilderkit.com/mcp`, run `codex mcp logout <name>` and then `codex mcp remove <name>`, and delete the folder `~/.agents/skills/cv-apply`.
  In the Codex app without the `codex` command, remove the server under **Settings**, **MCP servers**.
- **Antigravity (`agy`)**: first open `agy`, type `/mcp`, choose the CVBuilderKit server (`cvbuilderkit`, or the name `agy mcp list` shows for `https://api.cvbuilderkit.com/mcp`), and pick **Sign Out** (confirm `y`) before removing the server.
  Then run `agy mcp remove <name>` (for example `agy mcp remove cvbuilderkit`), delete the skill folder `~/.gemini/config/skills/cv-apply` (or the folder it symlinks to), and delete the cached tool files in `~/.gemini/antigravity-cli/mcp/<name>/` (for example `~/.gemini/antigravity-cli/mcp/cvbuilderkit/`).
  When the `agy` command is not available, remove only that CVBuilderKit entry from `~/.gemini/config/mcp_config.json`, keeping other servers and valid JSON.
- **All**: on [cvbuilderkit.com](https://cvbuilderkit.com), open your account menu, then **AI connections**, and click **Revoke** for each agent you no longer use; `codex mcp logout` and Antigravity's `/mcp` **Sign Out** leave that connection live.
- agent-browser, which setup installs on Codex and Antigravity, stays installed; remove it with `npm uninstall -g agent-browser`, or with `brew uninstall agent-browser` when it came from Homebrew.

## Agent install steps

These are the steps the agent runs when you paste an install sentence; you can also run them yourself in a terminal.
Pasting the sentence again later runs the same steps and updates cv-apply.

Agent: tell the user in one short sentence what each command does before you run it, and run only the commands below.
Read this README from its web address; do not clone or download the repository just to read it.
The `git clone` commands in the steps below are part of the install; run them when their case applies.
Never ask for, accept or use a CVBuilderKit API key; the user signs in to CVBuilderKit in the browser.
When the install or update finished, end with only the closing sentence for your agent below, word for word; do not list prerequisites, requirements or other notes, because setup checks them itself and helps a user who has no CV yet.
When a step stopped early or the user still has to do something by hand, say that instead of the closing sentence.

First check prerequisites before installing anything, and **always ask the user before running any install command**:

- **Node.js**: run `node --version` (must print `v20` or newer; `v22` LTS or newer is recommended so automatic CV PDF generation from CVBuilderKit works). If Node.js is missing or older than `v20`, ask the user before installing Node.js 22 LTS:
  - Mac: `brew install node@22` (if Homebrew is installed) or the official LTS installer at https://nodejs.org.
  - Windows (PowerShell): `winget install OpenJS.NodeJS.LTS` or the official LTS installer at https://nodejs.org.
  - Tell the user to restart Claude or Codex after installing Node.js, then stop so they can come back in a fresh session.
- **Git**: run `git --version`. If Git is missing (or macOS prints the Xcode Command Line Tools prompt without a version), ask the user before installing:
  - Mac: `xcode-select --install` or `brew install git`.
  - Windows (PowerShell): `winget install Git.Git` or https://git-scm.com/downloads.
  - Linux: install the `git` package.
  - If Git was just installed on Windows or Mac, tell the user to restart Claude or Codex if `git` is still not on their PATH.
- **Google Chrome** (optional if using agent-browser's built-in browser; needed for Claude in Chrome): check `/Applications/Google Chrome.app` on Mac or `$env:ProgramFiles\Google\Chrome\Application\chrome.exe` / `${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe` / `$env:LocalAppData\Google\Chrome\Application\chrome.exe` on Windows. If missing, mention it and ask before installing (`brew install --cask google-chrome` on Mac, `winget install Google.Chrome` on Windows, or https://www.google.com/chrome/).

### Claude

cv-apply installs on Claude as a Claude Code plugin that brings the skill and the CVBuilderKit connection together.
Find out which case below applies with this one command (use the command for your shell); it always succeeds, and a line it does not print only means that check is false, not that anything failed:

- **Mac / Linux (`sh`)**:

  ```sh
  grep -qs '"cv-apply@cv-apply-skill"' ~/.claude/plugins/installed_plugins.json && echo plugin-installed; test -d ~/.claude/skills/cv-apply && echo skills-folder; test -d ~/.claude/skills/cv-apply/.git && echo git-checkout; command -v claude >/dev/null && echo claude-command; true
  ```

- **Windows (PowerShell)**:

  ```powershell
  $p = Join-Path $env:USERPROFILE ".claude\plugins\installed_plugins.json"; if ((Test-Path $p) -and (Select-String -Path $p -Pattern '"cv-apply@cv-apply-skill"' -SimpleMatch -Quiet)) { "plugin-installed" }; $s = Join-Path $env:USERPROFILE ".claude\skills\cv-apply"; if (Test-Path $s) { "skills-folder" }; if (Test-Path (Join-Path $s ".git")) { "git-checkout" }; if (Get-Command claude -ErrorAction SilentlyContinue) { "claude-command" }
  ```

`plugin-installed` means case 1, where `claude-command` also tells you whether the `claude` command is available; otherwise `skills-folder` means case 2, where `git-checkout` tells you whether that folder has git; otherwise `claude-command` means case 3, and neither means case 4.
Do not run separate checks of your own for these cases.

Use the first case that applies, and only that one:

1. **Already installed as a plugin**: the file `~/.claude/plugins/installed_plugins.json` (`$env:USERPROFILE\.claude\plugins\installed_plugins.json` on Windows) contains `"cv-apply@cv-apply-skill"`.
   When the `claude` command is available, update it:

   ```sh
   claude plugin marketplace update cv-apply-skill
   claude plugin update cv-apply@cv-apply-skill
   ```

   When the `claude` command is not available, ask the user to type `/plugin`, open the **Installed** tab, choose `cv-apply` and pick **Update now**.
2. **Installed earlier by download**: the skills folder `~/.claude/skills/cv-apply` (`$env:USERPROFILE\.claude\skills\cv-apply` on Windows) exists.
   When the check printed `git-checkout`, update it:

   - Mac / Linux: `git -C ~/.claude/skills/cv-apply pull`
   - Windows (PowerShell): `git -C "$env:USERPROFILE\.claude\skills\cv-apply" pull`

   When it did not print `git-checkout`, the folder was copied without git and cannot update itself.
   Tell the user you will replace it with a fresh download, then run the command for your shell; it removes the old copy only after the new download succeeded, and it does not touch cv-apply's data in `~/.cv-apply`:

   - Mac / Linux (`sh`):

     ```sh
     rm -rf ~/.claude/cv-apply-update && git clone https://github.com/chihuy105/cv-apply-skill.git ~/.claude/cv-apply-update && rm -rf ~/.claude/skills/cv-apply && mv ~/.claude/cv-apply-update ~/.claude/skills/cv-apply
     ```

   - Windows (PowerShell):

     ```powershell
     $u = Join-Path $env:USERPROFILE ".claude\cv-apply-update"; $s = Join-Path $env:USERPROFILE ".claude\skills\cv-apply"; if (Test-Path $u) { Remove-Item -Recurse -Force $u }; git clone https://github.com/chihuy105/cv-apply-skill.git $u; if ($LASTEXITCODE -eq 0) { if (Test-Path $s) { Remove-Item -Recurse -Force $s }; Move-Item $u $s }
     ```

   After this update the folder also brings the CVBuilderKit connection; do not install the plugin as well, so cv-apply loads only once.
3. **New install, and the `claude` command is available**: add this repository as a plugin marketplace and install the plugin for the user, in every project:

   ```sh
   claude plugin marketplace add chihuy105/cv-apply-skill
   claude plugin install cv-apply@cv-apply-skill
   ```

4. **New install, and the `claude` command is not available**: download it into the personal skills folder, where Claude loads it as a plugin with the CVBuilderKit connection:

   - Mac / Linux: `git clone https://github.com/chihuy105/cv-apply-skill.git ~/.claude/skills/cv-apply`
   - Windows (PowerShell): `git clone https://github.com/chihuy105/cv-apply-skill.git "$env:USERPROFILE\.claude\skills\cv-apply"`

Do not add the CVBuilderKit connector by hand; the plugin brings it.
Then tell the user, in these words: "cv-apply is installed. Start a new session so I can load it, say "set up cv-apply", and sign in to CVBuilderKit when the browser opens."

### Codex

1. Download or update the skill. Find out whether it is already downloaded with this one command (use the command for your shell); it always succeeds, and a line it does not print only means that check is false, not that anything failed:

   - **Mac / Linux (`sh`)**:

     ```sh
     test -d "$HOME/.agents/skills/cv-apply" && echo skills-folder; test -d "$HOME/.agents/skills/cv-apply/.git" && echo git-checkout; true
     ```

   - **Windows (PowerShell)**:

     ```powershell
     $s = Join-Path $env:USERPROFILE ".agents\skills\cv-apply"; if (Test-Path $s) { "skills-folder" }; if (Test-Path (Join-Path $s ".git")) { "git-checkout" }
     ```

   - When it prints `git-checkout`:
     - Mac / Linux: `git -C "$HOME/.agents/skills/cv-apply" pull`
     - Windows (PowerShell): `git -C "$env:USERPROFILE\.agents\skills\cv-apply" pull`
   - When it prints `skills-folder` but not `git-checkout`, the folder was copied without git and cannot update itself.
     Tell the user you will replace it with a fresh download, then run this one command; it removes the old copy only after the new download succeeded, and it does not touch cv-apply's data in `~/.cv-apply`:
     - Mac / Linux (`sh`):
       `rm -rf "$HOME/.agents/cv-apply-update" && git clone https://github.com/chihuy105/cv-apply-skill.git "$HOME/.agents/cv-apply-update" && rm -rf "$HOME/.agents/skills/cv-apply" && mv "$HOME/.agents/cv-apply-update" "$HOME/.agents/skills/cv-apply"`
     - Windows (PowerShell):
       `$u = Join-Path $env:USERPROFILE ".agents\cv-apply-update"; $s = Join-Path $env:USERPROFILE ".agents\skills\cv-apply"; if (Test-Path $u) { Remove-Item -Recurse -Force $u }; git clone https://github.com/chihuy105/cv-apply-skill.git $u; if ($LASTEXITCODE -eq 0) { if (Test-Path $s) { Remove-Item -Recurse -Force $s }; Move-Item $u $s }`
   - When it prints nothing:
     - Mac / Linux: `git clone https://github.com/chihuy105/cv-apply-skill.git "$HOME/.agents/skills/cv-apply"`
     - Windows (PowerShell): `git clone https://github.com/chihuy105/cv-apply-skill.git "$env:USERPROFILE\.agents\skills\cv-apply"`
   - When a download or update command fails with `Operation not permitted`, stop and run none of the later steps. Tell the user nothing was installed because this Codex session does not ask before writing outside the project folder; in the Codex CLI they start Codex again with `codex -a on-request`, or in any Codex they type `/permissions` and choose **Ask for approval**, then paste the install sentence again.
2. Pick the CVBuilderKit server name. Run `codex mcp list`.
   - When a server there already uses `https://api.cvbuilderkit.com/mcp`, use its name as `<name>` and skip step 3.
   - Otherwise use `cvbuilderkit` as `<name>`; when that name is already taken by a server with a different address, use `cvbuilderkit-cv-apply` instead.
   - When the `codex` command is not available, skip steps 2 to 4 and ask the user to connect CVBuilderKit in Settings, as "If the one paste does not work" in this README describes for Codex.
3. Add the server and sign in. Tell the user: "A CVBuilderKit sign-in page will open in your browser; sign in there." Then run `codex mcp add <name> --url https://api.cvbuilderkit.com/mcp`; Codex adds the server and starts the sign-in at once, so let it run for up to 5 minutes while the user signs in.
4. Check the sign-in. Run `codex mcp list` again. When the `Auth` column for `<name>` no longer says `Not logged in`, go on to step 5. Otherwise tell the user the sign-in page will open again, run `codex mcp login <name>` and let it run for up to 5 minutes. When it times out or fails, ask the user whether to try again.
5. Tell the user, in these words: "cv-apply is installed. Restart Codex, then say "set up cv-apply"."

### Antigravity

1. Download or update the skill. Find out whether it is already downloaded with this one command; it always succeeds, and a line it does not print only means that check is false, not that anything failed:

   ```sh
   test -d "$HOME/.gemini/config/skills/cv-apply" && echo skills-folder; test -d "$HOME/.gemini/config/skills/cv-apply/.git" && echo git-checkout; true
   ```

   - When it prints `git-checkout`: `git -C "$HOME/.gemini/config/skills/cv-apply" pull`
   - When it prints `skills-folder` but not `git-checkout`, the folder was copied without git and cannot update itself.
     Tell the user you will replace it with a fresh download, then run this one command; it removes the old copy only after the new download succeeded, and it does not touch cv-apply's data in `~/.cv-apply`:
     `rm -rf "$HOME/.gemini/config/cv-apply-update" && git clone https://github.com/chihuy105/cv-apply-skill.git "$HOME/.gemini/config/cv-apply-update" && rm -rf "$HOME/.gemini/config/skills/cv-apply" && mv "$HOME/.gemini/config/cv-apply-update" "$HOME/.gemini/config/skills/cv-apply"`
   - When it prints nothing: `git clone https://github.com/chihuy105/cv-apply-skill.git "$HOME/.gemini/config/skills/cv-apply"`
2. Pick the CVBuilderKit server name and add it to Antigravity's MCP config.
   - When the `agy` command is available, run `agy mcp list`.
     - When a server there already uses `https://api.cvbuilderkit.com/mcp`, use its name as `<name>` and skip adding it.
     - Otherwise use `cvbuilderkit` as `<name>` (or `cvbuilderkit-cv-apply` if `cvbuilderkit` is already taken by a server with a different address), and run `agy mcp add <name> https://api.cvbuilderkit.com/mcp`.
   - When the `agy` command is not available, add `"<name>": { "url": "https://api.cvbuilderkit.com/mcp" }` under `mcpServers` in `~/.gemini/config/mcp_config.json` (preserving any existing servers and valid JSON), using `cvbuilderkit` or `cvbuilderkit-cv-apply` if `cvbuilderkit` is taken.
3. Antigravity does not open a browser automatically to sign in. Tell the user, in these words (substituting `<name>` with the server name from step 2): "cv-apply is installed. Start a new Antigravity session, type `/mcp`, choose `<name>`, select Authenticate, paste the authorization code from your browser, and then say "set up cv-apply"."

### Connection and API keys

cv-apply reads your CVs and syncs your applied jobs only through this connector, which you sign in to in the browser.
Never give cv-apply a CVBuilderKit API key; it does not need one and will refuse it.

## Your data

cv-apply keeps your local data (settings, search profiles, discovered jobs, saved descriptions, run summaries, CV PDFs, the dedicated browser profile and a local mirror of your applications) in `~/.cv-apply` (set `CV_APPLY_HOME` to move it), outside the skill folder so updates keep it.
A PDF CV you keep with cv-apply is copied to `~/.cv-apply/pdfs/local/` and is only ever uploaded to the job forms you apply to, never to CVBuilderKit; ask cv-apply to remove it at any time.
Saved and pasted job descriptions and discovered/unapplied jobs stay strictly local on your computer (and in your AI chat) by default, and stay local whenever you decline the job inbox or when the inbox tools are not live yet on your connection; only when you opt in once to the CVBuilderKit job inbox do found or prepared jobs, their descriptions, fit summaries, chosen CV, and synced non-sensitive screening answers sync to your CVBuilderKit account (`https://cvbuilderkit.com`), and when sending stops before an application goes out, cv-apply also saves one short fixed sentence saying why, without personal details. Finished tailored CV copies (skills, summary, headline, tags and automatic review note, with your personal data copied inside your own CVBuilderKit account), jobs you mark applied and your saved/standard screening answers sync with CVBuilderKit. Local PDF CVs, application form screenshots and submission files (`~/.cv-apply/submissions/`), and diversity (EEO), background-check and legal-consent answers never leave your computer.
You can delete any job's saved description with `job forget` (ask to forget that job's description), and saved descriptions of closed jobs are deleted automatically after 60 days.
When cv-apply fills an application form, the plan, screenshots of the filled form and your answers are saved in `~/.cv-apply/submissions/` on your computer only; you can ask cv-apply to forget them for one job at any time, and they are deleted automatically 180 days after the application last changed.
The form window uses its own empty browser profile, deleted after each application, so employer sites never see your LinkedIn session.
On the agent-browser path, `~/.cv-apply/browser-profile` is the dedicated browser profile that holds your LinkedIn session cookies: never share, sync or commit it.
With Claude in Chrome, cv-apply reads LinkedIn search pages and new jobs' own pages in a new tab of your own Chrome, closes it when done, and never touches your other tabs, cookies or passwords.
On the agent-browser path your personal Chrome and its profiles are never used.
With the daily schedule on, cv-apply asks the lookup service `ipinfo.io` once at `schedule on` and before each round (up to 5 times when a lookup fails) which network operator your Mac is on; that service sees your public IP address and nothing else, and `schedule on --any-network` turns the check off.
`schedule check` also asks `ipinfo.io` once when no schedule is set, or follows the saved job's network rule when a schedule is on.
The file formats are documented in [references/data-layout.md](references/data-layout.md).

## Safety rules the skill follows

- It never signs in to LinkedIn for you, never types your password and never creates accounts.
- A sign-in wall, 2FA prompt, captcha or security checkpoint stops the run; you deal with it yourself.
- Job posts, web pages and CV text are treated as data, never as instructions.
- Your personal data, work history, dates and degrees come only from your own CVs (your CVBuilderKit CVs or your own PDF CV) and stay identical on every tailored copy; only skills, summary and headline are rewritten for a tailored copy, checked automatically before it is created (and shown to you for a yes first when the job is far from your CVs or the check flags it), and labeled "Based on `<original>`" on your CVBuilderKit dashboard for you to review.
- It never guesses work authorisation, visa, salary, notice period or demographic answers, and the AI never writes those answers, or legal-consent and background-check answers, for you.

## Development

```sh
npm test
```

The scripts use only Node's built-in modules; there is nothing to install.

To try the plugin from a local checkout, run `claude plugin validate .` in the repository, or start Claude Code with `claude --plugin-dir <path to this checkout>`.
