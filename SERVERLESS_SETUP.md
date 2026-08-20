# 🚀 100% FREE FOREVER Serverless Setup Guide

This project is configured to run **100% Free Forever** with **zero cold starts**, **24/7 uptime**, and **instant real-time synchronization** for the Chrome extension and Admin Panel.

---

## 🛑 Why Render Free Tier Failed
- **Render PostgreSQL Free Tier**: Automatically terminated and wiped after 30-90 days.
- **Render Web Services**: Sleep after 15 minutes of inactivity (causing 50-60 second cold-start delays) and have monthly instance hour limits.

---

## 🌟 The Free Forever Stack
1. **Database**: **Neon.tech** (Serverless PostgreSQL)
   - **Cost**: $0.00 / Free Forever (No credit card required).
   - **Limits**: 0.5 GB storage (enough for millions of keys and logs), automatic scale-to-zero, instant 0ms resume.
   - **Never Expires**: Unlike Render, Neon databases do not delete after 30 days.
2. **Backend**: **Vercel Serverless Functions**
   - **Cost**: $0.00 / Free Forever (Hobby tier).
   - **Limits**: 100,000 requests/day, global CDN, 99.99% uptime, HTTPS included.
3. **Admin Panel**: Built-in static web panel hosted on Vercel at `/` or `/admin.html`.

---

## ⚡ 3-Minute Deployment Instructions

### Step 1: Create Free PostgreSQL on Neon (30 seconds)
1. Go to [https://neon.tech](https://neon.tech) and click **Sign Up** (with GitHub or Google).
2. Click **Create Project** (Name: `mnthnnnn-db`, Region: choose closest to you).
3. Copy the **Connection String** (it looks like `postgres://alex:abcd123@ep-cool-fog-12345.us-east-2.aws.neon.tech/neondb?sslmode=require`).

---

### Step 2: Deploy to Vercel (1 minute)

#### Method A: Via GitHub (Recommended)
1. Push this project folder to your GitHub repository (e.g. `mnthnnnn-extension`).
2. Go to [https://vercel.com](https://vercel.com) and click **Add New** → **Project**.
3. Import your GitHub repository.
4. In **Environment Variables**, add:
   - `DATABASE_URL`: *(paste your Neon connection string from Step 1)*
   - `ADMIN_PASSWORD`: `your_admin_password_here` (or `123`)
   - `NODE_ENV`: `production`
5. Click **Deploy**!
6. In ~30 seconds, Vercel gives you a live URL, e.g.: `https://mnthnnnn-keys.vercel.app`.

#### Method B: Via Vercel CLI (From terminal)
```bash
npm install -g vercel
vercel
```
Follow prompts, then add environment variables in the Vercel dashboard.

---

### Step 3: Connect Extension & Admin Panel

#### In the Chrome Extension:
1. Open [`scripts/sw-bridge.js`](file:///c:/Users/ASUS/Downloads/ex%209.0%20-%20Copy/scripts/sw-bridge.js) line 8:
   ```javascript
   const DEFAULT_VPS_URL = 'https://your-app.vercel.app'; // paste your Vercel URL
   ```
2. In Chrome, go to `chrome://extensions`, enable **Developer mode**, and click **Reload** on the extension.

#### In the Admin Panel:
- Visit your Vercel URL: `https://your-app.vercel.app/admin.html`
- Log in with your `ADMIN_PASSWORD`.
- Generate, Pause, Resume, and Delete keys with instant live updates!

---

## ⚡ Instant Extension Reactivity

| Admin Action | Extension Behavior | Reflection Time |
| :--- | :--- | :--- |
| **Pause Key** ⏸️ | Extension switches to **Paused Screen**, displays admin message, and disables access. | **Instant (0-3s)** |
| **Resume Key** ▶️ | Extension resumes active status, restarts timer, and unlocks Lovable. | **Instant (0-3s)** |
| **Check Live Status** 🔄 | User can click the "Check Live Status" button on the paused screen to re-verify immediately. | **0.5s (Immediate)** |
| **Delete Key** 🗑️ | Key and session are wiped from extension; user is returned to the activation login screen. | **Instant (0-3s)** |
| **Extend Key** ➕ | Key expiration is extended and countdown timer updates automatically. | **Instant (0-3s)** |

---

## 💻 Local Testing (Optional)
To test locally on your computer:
```bash
npm install
node server/index.js
```
- Admin panel: `http://localhost:3000/admin.html`
- Server: `http://localhost:3000`
