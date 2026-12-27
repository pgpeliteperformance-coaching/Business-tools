# Instagram auto-reply

Answers comments on your Instagram posts by itself: a public reply, a DM with your link, or both. Same idea as ManyChat's comment automation, running on your own free Cloudflare account.

## How ManyChat does it

There's no secret to it. ManyChat uses Meta's official Instagram API, which anyone can use for their own account:

1. Someone comments. Instagram sends a notification (a "webhook") to the tool.
2. The tool checks the comment for your keyword.
3. It sends a DM with the **private reply** feature. Instagram allows one per comment, within 7 days.
4. It posts a public reply under the comment.

`worker.js` does those four steps. It also checks for missed comments every minute, never sends the same person the same rule's DM twice, retries failed DMs, and only posts the public reply once the DM has really gone out.

## What you need

- Your Instagram account set to **Professional** (Business or Creator) and **public**
- A free [Cloudflare](https://dash.cloudflare.com) account
- A free [Meta developer](https://developers.facebook.com) account
- A second Instagram account to test with. The tool ignores your own comments.

Do it on a computer. No terminal needed. Menu names may differ slightly from what's written here, because Meta and Cloudflare move them around.

## 1. Create the Meta app

1. At developers.facebook.com, go to **My Apps → Create app**. Choose the use case **Manage messaging and content on Instagram**.
2. Open **Use cases → Customize** and click **Add all required permissions**.
3. On the same page, under **API setup with Instagram login**, copy the **Instagram app ID** and **Instagram app secret**. Don't use the "App ID" under App settings → Basic: it looks right but fails at the last step.
4. Go to **App roles → Roles → Add People → Instagram Tester** and add your Instagram username.
5. On **instagram.com** (not the phone app), go to **Settings → Apps and websites → Tester invites** and accept.

## 2. Put it on Cloudflare

1. **Storage & Databases → D1 → Create database**. Name it `instagram-autoreply`.
2. **Workers & Pages → Create → Start with Hello World**. Name it `instagram-autoreply` and deploy.
3. **Edit code**: delete what's there, paste in all of [`worker.js`](worker.js), and deploy.
4. In the Worker's **Bindings**, add a **D1 database**. Variable name: `DB`. Choose the database from step 1.
5. In **Settings → Variables and Secrets**, add three entries of type **Secret**:

   | Name | Value |
   | --- | --- |
   | `IG_APP_ID` | Instagram app ID |
   | `IG_APP_SECRET` | Instagram app secret |
   | `ADMIN_PASSWORD` | A long password you invent (16 characters or more) |

6. In **Settings → Trigger events**, add a **Cron Trigger** with the schedule `* * * * *` (every minute).
7. Open your Worker's address (`https://instagram-autoreply.….workers.dev`) and sign in. The bottom of the page lists the values for the next part.

## 3. Link the two

Copy each value from the bottom of your dashboard into the Meta app:

1. **Use cases → Customize → Set up Instagram business login**: paste the **Redirect URL**.
2. **Configure webhooks** on the same page: paste the **callback URL** and **verify token**, save, then subscribe to **comments**.
3. **App settings → Basic**: paste the privacy, terms and data deletion addresses, add an icon and a category, and save.
4. **Publish** the app. Until you do, Instagram sends nothing and shows no error.
5. Back on your dashboard, click **Connect Instagram** and allow everything.

## 4. Test it

1. Create a rule: keyword `TESTING123`, a DM, and a public reply.
2. Comment `TESTING123` from your **second** account.
3. The DM should arrive in seconds, in that account's **message requests** if it doesn't follow you.

## If something isn't working

| What you see | Likely cause |
| --- | --- |
| "Invalid platform app" | Wrong app ID. Use the **Instagram** app ID from step 1.3. |
| "Unsupported request" or "Insufficient developer role" | The tester invite wasn't accepted (step 1.5). |
| Nothing arrives, no errors | The app isn't published (step 3.4), or your account is private. |
| Replies take about a minute | The webhook isn't set (step 3.2). The every-minute check is doing the work. |
| "The every-minute check hasn't run yet" | The Cron Trigger is missing (step 2.6). |

**App Review:** Meta's guides disagree on this. The comment guide says standard access is enough for an account you own. The webhook page says instant comment notifications need Advanced Access, which means App Review. Other self-hosted tools report working without it. If instant notifications never arrive, look at the every-minute check before applying for review.

## Good to know

- It sends at most 180 answers an hour, to stay clear of Instagram's limits. The rest wait their turn.
- It sends one DM per person. ManyChat extras such as button flows, follow-first gates and email capture aren't built in.
- Your secrets live in Cloudflare. Never put them in this repository.

## For developers

`node --test` in this folder runs the tests (Node 22+, no install). The API details were worked out from the MIT-licensed [chatmany](https://github.com/ryanlaiyanip-ctrl/chatmany) and [fewchat](https://github.com/jasonc00person/fewchat) projects. The code is written for this repo, apart from two small helpers (whole-word matching and reply rotation) adapted from chatmany.
