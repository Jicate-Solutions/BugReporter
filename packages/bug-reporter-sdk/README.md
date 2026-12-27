# @jicate-solutions/bug-reporter-sdk

**Version 1.3.0** - Complete Bug Bounty Platform SDK for React Applications

[![npm version](https://img.shields.io/npm/v/@jicate-solutions/bug-reporter-sdk.svg)](https://www.npmjs.com/package/@jicate-solutions/bug-reporter-sdk)
[![npm downloads](https://img.shields.io/npm/dm/@jicate-solutions/bug-reporter-sdk.svg)](https://www.npmjs.com/package/@jicate-solutions/bug-reporter-sdk)

---

## 🚀 Features

- 🐛 **Floating Bug Button** - One-click bug reporting widget
- 📸 **Mandatory Screenshot Capture** - Automatically captures page state
- 📎 **File Attachments** - Upload up to 5 files per bug report (NEW in v1.3.0)
- 🔍 **Automatic Console Logs** - Captures last 100 console logs automatically
- 🌐 **Network Request Capture** - Captures HTTP/XHR requests with timing info
- 📊 **Enhanced Bug Dashboard** - View bugs with filters, stats, and attachments (ENHANCED in v1.3.0)
- 🏆 **Leaderboard System** - Track top bug reporters with points and prizes (NEW in v1.3.0)
- 🔒 **Secure API Key Authentication** - Safe integration
- ⚡ **Lightweight** - Minimal performance impact
- 🎨 **Customizable** - Flexible configuration options
- 📱 **Mobile Responsive** - Works on all devices

---

## 📦 Installation

```bash
npm install @jicate-solutions/bug-reporter-sdk
```

**Peer Dependencies:**
- React 18.x or 19.x
- React DOM 18.x or 19.x
- lucide-react ^0.400.0 or higher

---

## 🔧 Quick Start

### 1. Get Your API Key

Register your application on the JKKN Bug Reporter Platform:
- Go to: `https://your-platform-url.com/org/your-org/applications`
- Create or select your application
- Copy the API key from the application settings

### 2. Wrap Your App with BugReporterProvider

**For Next.js 13+ (App Router):**

```tsx
// app/layout.tsx
import { BugReporterProvider } from '@jicate-solutions/bug-reporter-sdk';

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <BugReporterProvider
          apiKey={process.env.NEXT_PUBLIC_BUG_REPORTER_API_KEY!}
          apiUrl={process.env.NEXT_PUBLIC_BUG_REPORTER_API_URL!}
          enabled={true}
          debug={process.env.NODE_ENV === 'development'}
          userContext={{
            email: 'user@example.com',  // Optional: Current user email
            name: 'John Doe'             // Optional: Current user name
          }}
        >
          {children}
        </BugReporterProvider>
      </body>
    </html>
  );
}
```

**For Create React App:**

```tsx
// src/App.tsx
import { BugReporterProvider } from '@jicate-solutions/bug-reporter-sdk';

function App() {
  return (
    <BugReporterProvider
      apiKey={process.env.REACT_APP_BUG_REPORTER_API_KEY!}
      apiUrl={process.env.REACT_APP_BUG_REPORTER_API_URL!}
      enabled={true}
    >
      <YourApp />
    </BugReporterProvider>
  );
}
```

### 3. Set Environment Variables

Create a `.env.local` file:

```env
# Next.js
NEXT_PUBLIC_BUG_REPORTER_API_KEY=app_xxxxxxxxxxxxxxxxxxxxx
NEXT_PUBLIC_BUG_REPORTER_API_URL=https://your-platform.vercel.app

# Create React App
REACT_APP_BUG_REPORTER_API_KEY=app_xxxxxxxxxxxxxxxxxxxxx
REACT_APP_BUG_REPORTER_API_URL=https://your-platform.vercel.app
```

### 4. Test It!

A red bug button will appear in the bottom-right corner. Click it to:
1. 📸 Automatically capture a screenshot
2. 📎 Optionally attach files (images, PDFs, logs)
3. 📝 Fill out the bug report form
4. 🚀 Submit with console logs and network trace included

---

## 🆕 What's New in v1.3.0

### 📎 File Attachments

Upload up to 5 files per bug report to provide more context:

- **Supported File Types:** Images (PNG, JPG, GIF, WebP), PDF, TXT, CSV, JSON
- **File Size Limit:** 10MB per file
- **Image Previews:** Thumbnails for image files
- **Drag & Drop:** Easy file selection
- **Validation:** Automatic size and type checking

**How to Use:**
1. Click the bug button
2. Fill out bug details
3. Click "Choose Files" to add attachments
4. Preview shows selected files
5. Remove files if needed
6. Submit report

### 🔍 Enhanced Bug Viewing (MyBugsPanel)

Completely redesigned bug viewing experience:

- **📊 Statistics Dashboard:** Total, Open, In Progress, Resolved counts
- **🎯 Advanced Filtering:** Filter by status (All, Open, In Progress, Resolved, Closed)
- **📋 Expandable Cards:** Click to view full details
- **📎 Attachment Viewer:** Grid layout with image previews
- **🏷️ Status & Category Badges:** Color-coded visual indicators
- **⏰ Smart Dates:** "Just now", "5m ago", "2h ago" formatting
- **🔗 Clickable Links:** Page URLs and attachment links open in new tab
- **✨ Modern Design:** Professional UI with hover effects

### 🏆 Leaderboard System (NEW)

Track and reward top bug reporters:

- **🥇 Medal System:** Gold, Silver, Bronze for top 3
- **📅 Period Toggles:** All Time, This Week, This Month
- **🎁 Prize Display:** Shows weekly/monthly prize amounts
- **📊 Points System:** Configurable points per priority level
- **👤 User Profiles:** Avatar, name, email display
- **📈 Rankings:** Bugs count and total points per user
- **🎨 Beautiful Table:** Professional leaderboard design

---

## 🤖 AI Tasks (NEW in v1.4.0)

Your app can run its **approved AI tasks** on the JICATE AI boxes. No AI provider account is needed, but **a server key is**, on top of the API key you use for bug reports.

### Which way your app must call

| Your app | How to run AI tasks |
|---|---|
| Any app, unless told otherwise | From **your own server**, with both keys: see [From your own server](#from-your-own-server-with-the-server-key) |
| One of the few apps that had AI before the server key was required | `useAiTask()` and `runAiTask()` keep working with the API key alone, until the platform admin moves your app to a server key |

This SDK never sends the server key, because it runs in browsers. So for every other app `useAiTask()` and `runAiTask()` come back `rejected` with `SERVER_KEY_REQUIRED` (401), also when you call them on a server.

### Before you start

- **Switch it on first.** AI is off for every app until a platform admin turns it on for your app in the Control Tower and adds the tasks your app may run. Until then every call comes back `rejected` with `ai_not_enabled` or `task_not_permitted`.
- **Answers are queued, not instant.** A run waits its turn behind other work. Expect anything from a few seconds to a few minutes. The helper waits up to 3 minutes by default, then returns `timeout` (the job may still finish later).
- **Rate limit:** 30 new runs a minute per app (checking on a running job is not counted). Over the limit you get `RATE_LIMIT_EXCEEDED` with the seconds to wait. The helper does not retry for you.

### From your own server, with the server key

Ask the platform admin for your app's server key (it starts with `brs_`). Keep it in a server-only environment variable. Never put it in a `NEXT_PUBLIC_` variable, in browser code or in the SDK's settings.

```ts
// Server code only (an API route or a server action).
const door = `${process.env.NEXT_PUBLIC_BUG_REPORTER_API_URL}/api/v1/public/ai/run`;
const headers = {
  'Content-Type': 'application/json',
  'X-API-Key': process.env.NEXT_PUBLIC_BUG_REPORTER_API_KEY!,
  'X-Server-Key': process.env.BUG_REPORTER_SERVER_KEY!,
};

// 1. Queue the task: 202 with { success: true, data: { job_id } }
const queued = await fetch(door, {
  method: 'POST',
  headers,
  body: JSON.stringify({ task: 'leak.coach', payload: { question: '…' } }),
}).then((r) => r.json());
if (!queued.success) throw new Error(queued.error.code);

// 2. Ask again every few seconds until data.status is 'done' (data.result) or 'error' (data.error)
const answer = await fetch(`${door}?job_id=${queued.data.job_id}`, { headers }).then((r) => r.json());
```

Check who is asking in your own route before you call the door: whoever can reach that route can use your app's AI runs.

### In a React component: `useAiTask()`

Only for apps that work without a server key (see the table above).

Inside `BugReporterProvider` the hook uses the provider's `apiKey` and `apiUrl`. It works even when the bug widget is switched off with `enabled={false}`.

```tsx
'use client';
import { useAiTask } from '@jicate-solutions/bug-reporter-sdk';

export function CoachButton() {
  const { run, status, result, error, loading } = useAiTask();

  return (
    <div>
      <button
        disabled={loading}
        onClick={() => run('leak.coach', { question: 'Why did my answer lose marks?' })}
      >
        {loading ? 'Thinking…' : 'Ask the coach'}
      </button>
      {status === 'done' && <pre>{JSON.stringify(result, null, 2)}</pre>}
      {error && <p>Could not get an answer: {error.message}</p>}
    </div>
  );
}
```

`useAiTask({ timeoutMs, pollMs })` returns `{ run, status, result, error, loading, job_id }`.
`status` is `idle` before the first run, `running` while waiting, then `done`, `error`, `timeout` or `rejected`.
`run(task, payload, { dedupe_key })` also returns the same outcome as a promise.

### Anywhere else: `runAiTask()`

A plain async function, no React needed. Pass the API key and URL yourself. Like the hook, only for apps that work without a server key.

```ts
import { runAiTask } from '@jicate-solutions/bug-reporter-sdk';

const out = await runAiTask({
  task: 'leak.coach',                 // must be on your app's approved list
  payload: { question: '…' },         // the task's input object
  apiKey: process.env.NEXT_PUBLIC_BUG_REPORTER_API_KEY!,
  apiUrl: process.env.NEXT_PUBLIC_BUG_REPORTER_API_URL!,
  // optional: timeoutMs (default 180000, held to 1 s..15 min), pollMs (default 2500, min 500, grows to 15 s),
  //           dedupe_key (same key and same payload → same running job), debug
});

if (out.status === 'done') console.log(out.result);
else console.warn(out.status, out.error?.code, out.error?.message);
```

It returns `{ status, result, error, job_id }` and does not throw for refusals, failed jobs or timeouts. It throws only if `apiKey`, `apiUrl` or `task` is missing.

### What the outcomes look like

| `status` | `error.code` | What it means | What to do |
|---|---|---|---|
| `done` | — | `result` holds the answer | Use it |
| `error` | `job_failed` | The task ran and failed; `error.message` says why | Show a friendly message, maybe retry |
| `timeout` | `timeout` | No answer within `timeoutMs`; `job_id` is kept | Try again later or raise `timeoutMs` |
| `rejected` | `SERVER_KEY_REQUIRED` (401) | Your app needs the server key, which this SDK does not send | Call the door [from your own server](#from-your-own-server-with-the-server-key) |
| `rejected` | `INVALID_SERVER_KEY` (401) | Only on calls from your own server: the server key is wrong, or none was issued for your app yet | Ask the platform admin |
| `rejected` | `ai_not_enabled` (403) | AI is not switched on for this app | Ask the platform admin |
| `rejected` | `task_not_permitted` (403) | This task is not on your app's approved list | Ask the platform admin to add it |
| `rejected` | `task_switched_off` (503) | The task is paused on the platform | Try later |
| `rejected` | `RATE_LIMIT_EXCEEDED` or `RATE_LIMITED` (429) | Over 30 runs a minute; `error.retryAfterSeconds` says how long to wait (sent with `RATE_LIMIT_EXCEEDED`; may be missing with `RATE_LIMITED`) | Wait, then run again |
| `rejected` | `payload_too_large` (413), `BAD_REQUEST` (400), `INVALID_API_KEY` (401) | The request itself was wrong | Fix the call |
| `rejected` | `AI_UNAVAILABLE` (502), `network_error` | The platform could not be reached | Try again shortly |

`error.httpStatus` carries the HTTP status when there was one. While waiting, the helper rides out short outages (5xx, network blips) and keeps checking until the timeout.

---

## 📚 API Reference

### BugReporterProvider Props

| Prop | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `apiKey` | `string` | ✅ Yes | - | Your application API key from the platform |
| `apiUrl` | `string` | ✅ Yes | - | Platform API URL (e.g., `https://bugs.example.com`) |
| `enabled` | `boolean` | ❌ No | `true` | Enable/disable bug reporting widget |
| `debug` | `boolean` | ❌ No | `false` | Enable debug logging in console |
| `userContext` | `object` | ❌ No | `undefined` | User information to attach to bug reports |
| `userContext.email` | `string` | ❌ No | - | Reporter's email address |
| `userContext.name` | `string` | ❌ No | - | Reporter's display name |
| `networkCapture` | `boolean` | ❌ No | `true` | Enable/disable network request capture |
| `networkBufferSize` | `number` | ❌ No | `10` | Max network requests to store (circular buffer) |
| `networkExcludePatterns` | `RegExp[]` | ❌ No | `[]` | URL patterns to exclude from capture |

### MyBugsPanel Component

Display and manage bugs submitted by the current user:

```tsx
import { MyBugsPanel } from '@jicate-solutions/bug-reporter-sdk';

function MyBugsPage() {
  return (
    <div className="container">
      <h1>My Submitted Bugs</h1>
      <MyBugsPanel />
    </div>
  );
}
```

**Features:**
- Statistics bar with bug counts
- Filter by status
- Expandable bug cards
- Attachment grid viewer
- Screenshot preview
- Status badges

**No props required** - Uses context from `BugReporterProvider`.

### LeaderboardPanel Component (NEW in v1.3.0)

Display leaderboard rankings for bug reporters:

```tsx
import { LeaderboardPanel } from '@jicate-solutions/bug-reporter-sdk';

function LeaderboardPage() {
  return (
    <div className="container">
      <LeaderboardPanel
        applicationId="your-app-id"
        limit={10}
        defaultPeriod="all-time"
      />
    </div>
  );
}
```

**Props:**

| Prop | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `applicationId` | `string` | ✅ Yes | - | Application ID to show leaderboard for |
| `limit` | `number` | ❌ No | `10` | Maximum number of entries to display |
| `defaultPeriod` | `'all-time' \| 'weekly' \| 'monthly'` | ❌ No | `'all-time'` | Initial time period |

**Features:**
- Period selector (All Time, This Week, This Month)
- Prize information display
- Points system breakdown
- Top 3 with medal icons
- User avatars and profiles
- Sortable rankings

---

## 📖 Usage Examples

### Basic Setup (Minimal)

```tsx
import { BugReporterProvider } from '@jicate-solutions/bug-reporter-sdk';

<BugReporterProvider
  apiKey="app_your_api_key"
  apiUrl="https://bugs.yourplatform.com"
>
  <YourApp />
</BugReporterProvider>
```

### With User Context

```tsx
import { BugReporterProvider } from '@jicate-solutions/bug-reporter-sdk';

<BugReporterProvider
  apiKey="app_your_api_key"
  apiUrl="https://bugs.yourplatform.com"
  userContext={{
    email: currentUser.email,
    name: currentUser.name
  }}
>
  <YourApp />
</BugReporterProvider>
```

### Complete Dashboard with All Components

```tsx
import {
  BugReporterProvider,
  MyBugsPanel,
  LeaderboardPanel
} from '@jicate-solutions/bug-reporter-sdk';

function BugDashboard() {
  return (
    <BugReporterProvider
      apiKey={process.env.NEXT_PUBLIC_BUG_REPORTER_API_KEY!}
      apiUrl={process.env.NEXT_PUBLIC_BUG_REPORTER_API_URL!}
      userContext={{
        email: user.email,
        name: user.name
      }}
    >
      <div className="dashboard">
        <section>
          <h2>My Bug Reports</h2>
          <MyBugsPanel />
        </section>

        <section>
          <h2>Leaderboard</h2>
          <LeaderboardPanel
            applicationId="your-app-id"
            limit={20}
            defaultPeriod="monthly"
          />
        </section>
      </div>
    </BugReporterProvider>
  );
}
```

### Disable in Production

```tsx
<BugReporterProvider
  apiKey={process.env.NEXT_PUBLIC_BUG_REPORTER_API_KEY!}
  apiUrl={process.env.NEXT_PUBLIC_BUG_REPORTER_API_URL!}
  enabled={process.env.NODE_ENV !== 'production'} // Only dev/staging
>
  <YourApp />
</BugReporterProvider>
```

---

## 🎯 How It Works

### Step 1: User Encounters a Bug
User clicks the red floating bug button (bottom-right).

### Step 2: Screenshot Capture (Automatic)
- Page screenshot captured automatically using `html2canvas`
- Takes ~800ms for optimal quality
- If capture fails, widget doesn't open (user can retry)

### Step 3: User Fills Form
- **Category** (required): Bug, Feature Request, UI/Design, Performance, Security, Other
- **Title** (required): Min 5 characters
- **Description** (required): Min 10 characters
- **Attachments** (optional): Up to 5 files, 10MB each
- **Screenshot** (required): Shows preview and status

### Step 4: Console Logs & Network Trace (Automatic)
- SDK captures console activity from the moment it loads
- Stores last 100 logs with timestamps
- Captures last 10 network requests with timing info

### Step 5: Submit Bug Report
Complete payload sent to platform with all context data.

---

## 🔐 Security

- API keys are scoped to specific applications
- File uploads validated for type and size
- Sensitive headers automatically filtered from network trace
- Screenshots are base64 encoded and stored securely
- Console logs sanitized before transmission
- User context is optional and controllable
- All attachments stored in secure Supabase Storage

---

## 📊 Performance

- **Bundle Size:** ~25 KB gzipped (increased from v1.2.0 due to new components)
- **Screenshot Capture:** ~800ms average
- **File Upload:** Depends on file size and network
- **Console Logging:** Minimal overhead (< 1ms per log)
- **Memory Usage:** Stores last 100 logs (~50-100 KB)
- **Network Capture:** Circular buffer, minimal memory impact

---

## 🌐 Browser Support

- Chrome 90+
- Edge 90+
- Firefox 88+
- Safari 14+
- Mobile browsers (iOS Safari 14+, Chrome Mobile)

---

## 📄 Changelog

### v1.4.0
- 🤖 AI tasks: `runAiTask()` and `useAiTask()` run your app's approved AI tasks (most apps need a server key and call from their own server instead, see AI Tasks)

### v1.3.0 (2026-01-02)
- ✨ **NEW:** File attachment support (up to 5 files, 10MB each)
- ✨ **NEW:** LeaderboardPanel component with period toggles
- ✨ **NEW:** Prize display and points system visualization
- ✨ **ENHANCED:** MyBugsPanel with statistics, filters, and attachment viewer
- ✨ **ENHANCED:** Expandable bug cards with full details
- 🎨 **IMPROVED:** Modern UI with status badges and category badges
- 🎨 **IMPROVED:** Smart date formatting ("5m ago", "2h ago")
- 📎 **IMPROVED:** Attachment grid viewer with image previews
- 🏆 **IMPROVED:** Medal system for top 3 leaderboard positions
- 🐛 **FIXED:** Status consistency (changed 'new' to 'open')

### v1.2.0 (2026-01-02)
- ✨ **NEW:** Network request capture for fetch() and XMLHttpRequest
- ✨ **NEW:** Configurable network buffer size (default: 10 requests)
- ✨ **NEW:** Custom exclude patterns for network capture via `networkExcludePatterns`
- 🔒 **SECURITY:** Automatic filtering of sensitive headers (Authorization, Cookie, API keys)
- 🔒 **SECURITY:** Auto-exclusion of SDK's own API calls to prevent recursion
- 📊 **ENHANCED:** Network request count added to metadata
- 🧹 **IMPROVED:** Automatic buffer clearing after successful bug submission

### v1.1.0 (2025-01-14)
- ✨ **NEW:** Mandatory screenshot capture - widget only opens after successful capture
- ✨ **NEW:** Automatic console log capture - captures last 100 logs with timestamps
- ✨ **NEW:** Enhanced validation - submit blocked without screenshot
- 🎨 **IMPROVED:** Better UX with visual feedback for required fields
- 🐛 **FIXED:** Screenshot failures now handled gracefully

### v1.0.7 (2025-01-10)
- 🐛 Bug fixes and performance improvements

### v1.0.0 (2025-01-04)
- 🎉 Initial release

---

## 🔄 Updating from Previous Versions

### From v1.2.0 to v1.3.0

```bash
npm install @jicate-solutions/bug-reporter-sdk@1.3.0
```

**✅ No breaking changes!** Fully backward compatible.

**New Features:**
- File attachments automatically available in bug widget
- Enhanced MyBugsPanel with new features
- LeaderboardPanel component ready to use

**Migration Steps:**
1. Update package version
2. (Optional) Add LeaderboardPanel to your dashboard
3. Enjoy enhanced bug viewing experience

### From v1.0.x or v1.1.0

```bash
npm install @jicate-solutions/bug-reporter-sdk@latest
```

All features work automatically - no configuration changes needed!

---

## 🐛 Troubleshooting

### Issue: File Upload Fails

**Symptoms:**
- Error message when selecting files
- Files not appearing in bug report

**Solutions:**
1. **Check File Size:** Max 10MB per file
2. **Check File Type:** Only images, PDFs, text files, CSV, JSON allowed
3. **Check File Count:** Max 5 files per report
4. **Browser Compatibility:** Use modern browsers

### Issue: Leaderboard Not Showing

**Symptoms:**
- "Leaderboard is disabled" message
- No leaderboard data

**Solutions:**
1. **Check Configuration:** Verify leaderboard is enabled in organization settings
2. **Check Application ID:** Ensure correct `applicationId` prop
3. **Check API Key:** Verify API key has access to application
4. **Check Network:** Open browser DevTools to see API errors

### Issue: Screenshot Not Capturing

**Symptoms:**
- Widget doesn't open after clicking button
- Error: "Failed to capture screenshot. Please try again."

**Solutions:**
1. **Check CORS:** Ensure all external images/resources have CORS enabled
2. **Browser Compatibility:** Use modern browsers (Chrome, Edge, Firefox, Safari)
3. **Canvas Tainted:** Check for cross-origin images without `crossOrigin="anonymous"`
4. **Try Again:** Close any overlays/modals and retry

---

## 🤝 Contributing

Contributions are welcome! Please follow these steps:

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/amazing-feature`
3. Commit changes: `git commit -m 'Add amazing feature'`
4. Push to branch: `git push origin feature/amazing-feature`
5. Open a pull request

---

## 📞 Support

- **GitHub Issues:** [Report a bug](https://github.com/boobalan-jkkn/centralized-bug-reporter/issues)
- **Email:** boobalan@jkkn.ac.in
- **Documentation:** https://your-platform-url.com/docs

---

## 📜 License

MIT © Boobalan JKKN

---

## 🔗 Links

- **npm Package:** https://www.npmjs.com/package/@jicate-solutions/bug-reporter-sdk
- **GitHub Repository:** https://github.com/boobalan-jkkn/centralized-bug-reporter
- **Bug Reporter Platform:** https://your-platform.vercel.app

---

**Made with ❤️ by JKKN Team**
