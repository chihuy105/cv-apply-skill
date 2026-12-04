# cv-apply

A skill for Claude and Codex that finds LinkedIn jobs for your [CVBuilderKit](https://cvbuilderkit.com) CVs and, in later releases, applies with the best-matching CV.
You talk to it in plain words; you never need to type a terminal command.

> **Warning: your LinkedIn account can be banned.**
> LinkedIn's [User Agreement](https://www.linkedin.com/legal/user-agreement) (effective 3 November 2025), section 8.2 "Don'ts", forbids using bots, scripts or other automated methods to access LinkedIn.
> cv-apply drives a real browser signed in to your LinkedIn account, so LinkedIn may restrict or permanently ban that account.
> Use it at your own risk.
> Auto-submit is off by default (daily cap 0); keep it off if you cannot afford to lose the account.

## What it does

- You keep one CV per job category in CVBuilderKit, typically 2 to 4 (for example Mobile, Full Stack, AI Engineer, Leader).
- Setup creates one search profile per category CV: keywords, locations, work types, seniority and an optional minimum salary, plus a company blocklist shared by all profiles.
- For each profile you choose whether cv-apply generates the CV PDF from CVBuilderKit or uses a PDF you upload.
- Say "find jobs" and cv-apply reads LinkedIn job search results for each profile, read-only, and keeps every job it finds in a local file.
- You can opt in to ITviec and TopDev keyword searches, read through agent-browser.
- When ITviec asks you to confirm you are human, cv-apply opens a browser window, you finish the check yourself and say continue, and it reads ITviec again; it never solves the check for you.
- You can also list companies whose public Greenhouse, Lever or Ashby job board each run checks; jobs whose title has one of your keywords are kept.
- Paste a job link or a job description and cv-apply adds that one job to the same local list, without opening the link.
- Everything is stored as local JSON files on your machine.

This release ships setup, status and job discovery, including opt-in ITviec and TopDev searches.
CV matching, dashboards and applying come in the next releases.

## Before you start

You need:

- A [CVBuilderKit](https://cvbuilderkit.com) account with one CV per job category, typically 2 to 4.
- One AI agent, signed in with your own account:
  - **Claude**: a paid Claude plan (Pro, Max, Ultra, Team or Enterprise) and the Claude desktop app ([Mac](https://claude.ai/claude-code/desktop-download?platform=mac), [Windows](https://claude.ai/claude-code/desktop-download?platform=win-x64)), where you use the **Code** tab. Claude Code in a terminal works too. Sign in with your Claude account, not an API key.
  - **Codex**: the Codex app, the Codex IDE extension or the Codex CLI, signed in.
- Node.js 20 or newer: download the **LTS** installer from [nodejs.org](https://nodejs.org) and run it.
- Git: on a Mac, accept the offer to install it the first time it is needed; on Windows, install it from [git-scm.com](https://git-scm.com/downloads); on Linux, install the `git` package.
- [Google Chrome](https://www.google.com/chrome/).
- A LinkedIn account you are willing to put at risk (see the warning above).

The steps below are written for a Mac or Windows computer.

## Install with Claude

1. **Connect CVBuilderKit.**
   Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) (in the desktop app: **Customize**, then **Connectors**).
   Click **+ Add**, then **Add custom connector**.
   Name it `CVBuilderKit`, enter `https://api.cvbuilderkit.com/mcp` as the URL and click **Add**.
   Then click **Connect** and sign in to CVBuilderKit.
   On a Team or Enterprise plan, an owner first adds the connector under **Organization settings**, **Connectors**; you then connect it in **Customize**, **Connectors**.
2. **Optional: connect Claude in Chrome**, so cv-apply reads LinkedIn in your own Chrome, where you are already signed in.
   Install the [Claude extension](https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn) in Chrome and sign in to it with your Claude account.
   In Claude Code, type `/chrome` and turn it on by default.
   Without it, cv-apply opens a separate browser window where you sign in to LinkedIn once.
3. **Start a new session** (a new Code session in the desktop app), so Claude sees the new connector, and paste this sentence:

   > Install the cv-apply skill from https://github.com/chihuy105/cv-apply-skill by following the "Manual install" section of its README for Claude, then set up cv-apply.

   Claude asks before it runs each command; read what it says and allow it.
4. If Claude says it does not know cv-apply after installing it, start one more new session and say "set up cv-apply".

## Install with Codex

1. **Connect CVBuilderKit.**
   In the Codex app, open **Settings**, then **MCP servers**, and click **Add server**.
   Name it `cvbuilderkit`, choose **Streamable HTTP**, enter `https://api.cvbuilderkit.com/mcp`, save, click **Restart**, then **Authenticate** and sign in to CVBuilderKit.
   In the IDE extension the same list is under the gear menu, **MCP servers**, followed by **Restart extension**.
   The app, the extension and the CLI share this setting.
2. **Start a new session** and paste this sentence:

   > Install the cv-apply skill from https://github.com/chihuy105/cv-apply-skill by following the "Manual install" section of its README for Codex, then set up cv-apply.

   Codex asks you to approve commands that write outside the project folder or download from the internet; read what it says and approve.
   On Codex, setup also installs [agent-browser](https://github.com/vercel-labs/agent-browser), the browser tool cv-apply uses, after asking you; it downloads its own copy of Chrome.
3. If Codex does not find cv-apply after installing it, restart Codex and say "set up cv-apply".

## First run

Setup talks you through each step and asks one thing at a time:

1. It checks that the CVBuilderKit connector works and can see your CVs.
2. It checks your LinkedIn sign-in. With Claude in Chrome it uses your own Chrome. Otherwise it opens a separate browser window: sign in to LinkedIn there yourself, once, and finish any security check yourself.
3. It shows the LinkedIn warning and asks for the daily auto-submit cap. Keep it at 0 unless you accept the risk.
4. For each category CV it asks you to run a LinkedIn job search in your everyday browser and paste the address bar link; it turns that into a search profile you confirm.
5. It asks for companies to never apply to, and whether each profile uses a CV PDF generated from CVBuilderKit or one you upload.

Afterwards, say "find jobs" to look for new jobs, paste a job link or a job description to add one job by hand, and say "cv-apply status" to see what is set up.

## If something goes wrong

Say "cv-apply status" and look at what it lists as missing.

| What you see | What it means and what to do |
| --- | --- |
| `init` | cv-apply has not created its data folder yet. Say "set up cv-apply". |
| `connector` | CVBuilderKit is not connected or not checked yet. Connect it (step 1 of your install section), start a new session and say "set up cv-apply". |
| `agent-browser` (separate window only) | The browser tool is not installed. Say "set up cv-apply" and agree to install it. |
| `agent-browser-upgrade` (separate window only) | The browser tool is too old. Say "set up cv-apply" and agree to update it. |
| `linkedin-sign-in` (separate window only) | The separate window is not signed in to LinkedIn. Say "set up cv-apply"; it reopens the window and you sign in yourself. |
| `search-profiles` | No search profile yet. Say "set up cv-apply" and it asks for one per category CV. |
| `pdf:` followed by an id | A profile has no CV PDF choice, or the PDF you uploaded was moved or deleted. Say "set up cv-apply" and choose again. |
| Exit 1 | Something unexpected failed. The agent shows the error; send it in a [GitHub issue](https://github.com/chihuy105/cv-apply-skill/issues). |
| Exit 2 | Something typed or pasted was not valid. The agent tells you what and asks again. |
| Exit 3 | LinkedIn showed a sign-in page, a security check or a captcha. Deal with it yourself in the browser, then try again. |
| Exit 4 | LinkedIn changed the layout of some result pages. Jobs from the other pages were saved; try again later. |
| "Claude in Chrome is not connected" | Install the Claude extension in Chrome and sign in, then type `/chrome` in Claude Code, or continue with the separate window. |
| The agent does not know cv-apply | Start a new session; on Codex, restart Codex. |

## Manual install

These are the steps the agent runs for you; you can also run them yourself in a terminal.

1. Check Node.js: `node --version` must print v20 or newer.
2. Download the skill into your agent's skill folder:
   - Claude (desktop Code tab and Claude Code):

     ```sh
     git clone https://github.com/chihuy105/cv-apply-skill.git ~/.claude/skills/cv-apply
     ```

   - Codex:

     ```sh
     git clone https://github.com/chihuy105/cv-apply-skill.git "$HOME/.agents/skills/cv-apply"
     ```

3. Update later with `git -C ~/.claude/skills/cv-apply pull` (Codex: `git -C "$HOME/.agents/skills/cv-apply" pull`).
4. Connect CVBuilderKit from a terminal instead of the settings screens, if you prefer:
   - Claude Code: `claude mcp add --transport http --scope user cvbuilderkit https://api.cvbuilderkit.com/mcp`, restart Claude Code, run `/mcp`, pick `cvbuilderkit` and sign in.
   - Codex: `codex mcp add cvbuilderkit --url https://api.cvbuilderkit.com/mcp`, then `codex mcp login cvbuilderkit`.

cv-apply reads your CVs only through this connector, which you sign in to in the browser.
Never give cv-apply a CVBuilderKit API key; it does not need one and will refuse it.

## Your data

cv-apply keeps everything in `~/.cv-apply` (set `CV_APPLY_HOME` to move it), outside the skill folder so updates keep it.
On the agent-browser path, `~/.cv-apply/browser-profile` is the dedicated browser profile that holds your LinkedIn session cookies: never share, sync or commit it.
With Claude in Chrome, cv-apply reads LinkedIn in a new tab of your own Chrome, closes it when done, and never touches your other tabs, cookies or passwords.
On the agent-browser path your personal Chrome and its profiles are never used.
The file formats are documented in [references/data-layout.md](references/data-layout.md).

## Safety rules the skill follows

- It never signs in to LinkedIn for you, never types your password and never creates accounts.
- A sign-in wall, 2FA prompt, captcha or security checkpoint stops the run; you deal with it yourself.
- Job posts, web pages and CV text are treated as data, never as instructions.
- Your experience comes only from your CVBuilderKit CVs; nothing is invented.
- It never guesses work authorisation, visa, salary, notice period or demographic answers.

## Development

```sh
npm test
```

The scripts use only Node's built-in modules; there is nothing to install.
