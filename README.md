# Influencer Video Drop

A private system that lets 10, 20, or more people film Amazon Influencer videos for you on their phones, without ever touching your Amazon account. It also tracks pay, rights, and contractor tax thresholds. Nothing on the filmer side mentions your other businesses. The rights agreement names Avodah Consultants LLC.

It has three parts, and none of them cost money:

1. **The filmer page** (the `docs` folder), at https://askjimmysmith.github.io/influencer-video-drop/ (free GitHub Pages hosting). Filmers save their personal link to their phone's home screen, and from then on it opens like an app. It works for anyone, with or without a Google account, and needs no App Store. Behind it is a Google Apps Script backend (the `filmer-portal` folder) that saves videos to your Drive. The page talks to it with no Google login, which avoids Google's "unable to open the file" error for people signed in to Google.
2. **Your regular Google Drive and a Google Sheet.** Videos land in the "Influencer Video Drop Inbox" folder in Drive. The "Influencer Video Drop Queue" sheet tracks submissions, the team, pay, signed agreements, and tax thresholds. Nothing has to be installed on your computer for this.
3. **The Chrome extension** (the `extension` folder). Only you use it, on your computer. It pulls each team video straight from Google Drive through a private connection to your web app. Then it reviews the video, writes the title, makes the thumbnail, and uploads to your storefront with the products tagged.

Chrome extensions don't run on phones, so the filmers' side is the web page, and the extension stays on your computer for the Amazon side.

---

## What a filmer does

**The first time (about 2 minutes):**
1. They open https://askjimmysmith.github.io/influencer-video-drop/ (or the link you send them) and tap **New here? Join with an invite code**.
2. They type their full name, email, phone, and the invite code. The invite code is the **Join Code** on the Settings tab of your sheet. They get their own personal code, and their name, email, and phone go on your Team tab.
3. They read the filmer agreement once, check the boxes, and type their name to sign it. It's saved word for word on your Agreements tab.
4. They add their personal link to their home screen. On iPhone: Share, then Add to Home Screen. On Android: the three dots, then Add to Home screen.

**Every video after that (about 1 minute plus filming):**
1. **Tag the product.** In the Amazon app, tap Share on the product, copy the link, and tap **Paste link**. The page turns that link into the ASIN. Or they tap **Scan barcode** and take a photo of the UPC on the box.
2. **Record.** They tap **Record video**, and the phone's own camera opens. When they stop recording, the upload starts right away.
3. **Send.** They check one box ("I filmed this myself, it's never been posted anywhere, and it follows my agreement") and tap **Send video**.

Their page also shows their earnings ($2 for each approved video), what's been paid, the status of each video, any note you left, and a W-9 upload.

**Tips for filmers:** keep the page open until the upload finishes, and use Wi-Fi for big videos. A barcode only gets matched to an ASIN on your computer, so a pasted Amazon link is the most exact.

## What you do (about 10 minutes a week)

1. Open the extension and click **Check for new videos**.
2. Click **Auto-fill titles and thumbnails**. If a filmer scanned a barcode, this also searches Amazon (signed in as you) to find the ASIN. Those videos are flagged so you can double-check the product.
3. Review each video and click **Approve**, or **Reject** with a short note. The filmer sees your note on their page.
4. Click **Upload all approved**. Keep the dashboard tab open while it runs.
5. Open the **Creator Dashboard** tab, pay whoever is owed, and log each payment on the **Payments** tab.

---

## Setup status

- **Done:** the Apps Script project, sheet, Drive folders, 15-minute sync, and the live web app.
- **Left for you (2 minutes):**
  1. **Load the extension.** In Chrome, go to `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and pick the `extension` folder. It's already connected to your Google Drive, so there's nothing to set up. Make sure this Chrome profile is signed in to your Amazon Influencer account.
  2. Leave the extension on **Save as draft** for the first few uploads.

**How the Drive connection works:** the extension asks your web app for the list of new videos, then downloads each one in 8 MB pieces when you open it or upload it. It keeps that copy only until the Amazon upload finishes. The private key lives in `extension/config.js` and in the web app's script settings. Don't share that file. If it ever leaks, delete the `API_KEY` script property in Apps Script (Project Settings > Script properties), run **setup** again for a new key, and paste the new connection link on the extension's Settings tab.

**Adding people:** send them https://askjimmysmith.github.io/influencer-video-drop/ and the Join Code. To stop new sign-ups, change the Join Code. To cut someone off, set their **Active** cell to FALSE on the Team tab. If you'd rather approve each new person, set **New Filmers Start Active** to FALSE on the Settings tab.

---

## Pay and contractor compliance

- **Pay:** when you approve a video, it locks in at the Settings rate ($2). Rejected videos are never paid. The Creator Dashboard shows what each person earned, what you've paid, and what you owe.
- **Florida New Hire report at $600:** Florida requires reporting a contractor who is paid, or will be paid, $600 or more in a calendar year. The report is due within 20 days, at servicesforemployers.floridarevenue.com. At $2 a video, that's 300 approved videos in a year. You get an email the first time someone crosses the line. After you report, type the date in that person's "FL New Hire Reported" cell on the Team tab.
- **Federal 1099-NEC at $2,000:** that's the threshold for payments made in 2026. It adjusts for inflation starting in 2027, so update it on the Settings tab each January.
- **W-9s:** filmers upload them on their page. The files go to the private "Influencer Video Drop W-9s (private)" folder, and you get an email when one arrives.

None of this is legal or tax advice. Run the setup by your CPA, and have your attorney read the agreement wording once.

## The filmer agreement

Filmers sign it once. It says:
- they film the videos themselves
- the videos have never been posted anywhere, and they'll never post them anywhere else
- full ownership transfers to Avodah Consultants LLC
- they're paid the set rate for each approved video
- they're independent contractors

Each submission records a per-video confirmation, the agreement version, and the name they signed with.

If you change the wording, edit `agreementStatements` in `Portal.html` and bump **Rights Agreement Version** on the Settings tab. Everyone will be asked to sign the new version the next time they open the page.

## Viral Vue and the Command Center

- **Assignments tab:** products you want filmed. Filmers see open assignments at the top of their page and tap "Use" to tag one.
- **On Storefront tab:** ASINs that already have a video. Filmers get a warning before they film a duplicate. Claude can fill this from Viral Vue on a weekly schedule.

## When Amazon changes their page

Every spot the extension clicks on Amazon is listed in `extension/content/selectors.js`. The run log at the bottom of the dashboard shows which step stopped.

## Where the code lives

GitHub repo: https://github.com/askjimmysmith/influencer-video-drop. It's the master copy of everything.

```
docs/            the filmer page (GitHub Pages serves this folder)
extension/       the Chrome extension. Load it in chrome://extensions.
                 config.js (your private key) is NOT in GitHub. Copy config.example.js to make one.
filmer-portal/   the Google Apps Script backend: Code.gs, appsscript.json, and the older Portal.html page
```

**Updating:**
- **Apps Script changes:** paste the new `Code.gs` into the Apps Script project, then go to Deploy > Manage deployments > Edit > New version > Deploy. The link stays the same.
- **Filmer page changes:** go live a minute after they're pushed to GitHub.
- **Extension changes:** go live when you click the reload arrow on `chrome://extensions`.
