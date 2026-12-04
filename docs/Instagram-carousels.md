# Instagram carousels

Carousels are listed on the **Compositions** page: choose **Carousels** in the bar under the title (on a phone, the **Carousels** tab). Start one there with **New carousel**. To start one from photographs, select them in the Library or a shoot, choose **Add to composition…**, then **Instagram carousel**, and either **Create** a new carousel or pick one you already have. A new carousel starts with one slide per photo, in the order you picked them. Photos added to an existing carousel become candidates.

A carousel opens in the same editor as a composition and a zine: the name and bin on the left, **Progress · Review · Done** on the right, the slides on the wall, the panel beside it and the candidates below. Photos past the 20th slide stay candidates, and the candidates say how many didn't fit.

- **Slides.** The wall shows every slide in one row, about three in view (one on a phone): drag the row with the mouse, or swipe or scroll it, to move along. Dragging on a photo swaps it with another instead. Black slides have an outline so they show on the dark wall. Click a slide to choose it, then set its layout:
  - **One photo**: fitted inside the border.
  - **Two photos**: one above the other or side by side, whichever shows more of them (two landscapes stack, two portraits sit side by side), with the border between them as well.
  - **Three photos**: two portraits side by side and one landscape, portraits or landscape on top.
  - **Across two slides**: one photo across two slides, cropped to fit, so it runs on as you swipe. Use it for panoramas. The border stays on the outside edges; only the join is open. When the carousel already has 20 slides this choice is unavailable until you remove one.
  - **Blank**.
- **Moving photos.** **← Earlier** and **Later →** reorder slides, **+ Slide** adds one, up to Instagram's 20, and **Remove this slide** takes one out (with **Undo**). **Fill in order** puts candidates that are not placed into empty slots and then new slides.
- **Candidates.** As in a composition, candidates sit below the slides. Drag one onto a slide to place it, or drag a slide's photo onto another to swap them. On a phone, tap a slot and the candidates are listed first.
- **Shape**: 4:5 (1080×1350, Instagram's tallest feed post and the default), 3:4 (1080×1440) or 1:1 (1080×1080).
- **Border colour**: white, black or paper, the colour round the photos. It and the border width are also in the panel of a chosen slide, marked *All slides*.
- **Border**: 0–20 per cent of the slide's width.
- **Download slides** is in the **Done** panel (choose **Done** above it; Progress or Review reopens the carousel for changes): a zip of JPEGs named `slide-01.jpg`, `slide-02.jpg` and so on, in order.

The slides are made from each photograph's preview (2400 px on its longest side by default, see *Preview quality*), which is already the right way up and developed from RAW. Your originals are never changed. The bin by the name removes the carousel; your photographs stay in Frames.

## Post to Buffer

**Post to Buffer…**, below Download slides in the **Done** panel, sends the slides to [Buffer](https://buffer.com), which posts them to Instagram as one carousel (a single slide goes as an ordinary post).

1. The first time, Frames asks for a Buffer API key: in Buffer, open **Settings → API**, make a key and paste it in. Frames checks it with Buffer before keeping it. Each person connects their own Buffer account; the key is write-only (never shown again, and left out of backups). **Disconnect Buffer** in the same dialog forgets it.
2. Choose the Instagram account (only Instagram channels connected in Buffer are listed), write a caption (up to 2,196 characters, Buffer's limit), and choose **Add to queue** (the next free slot in that account's Buffer schedule) or **Save as draft** (to finish and schedule in Buffer).

Buffer cannot take uploaded pictures through its API: it fetches each slide from an address on the internet when the post goes out, which can be days later. So:

- **Frames needs a public https address**, set as the public address under Settings → Sign-in & access (the [Cloudflare tunnel](Cloudflare-tunnel) sets it for you). Without one, Post to Buffer explains what is missing and sends nothing.
- Frames saves a copy of the slides when you send them and serves them at a secret, unguessable address under `/b/` that needs no sign-in, so Buffer can fetch them. Leave Frames reachable until the post has gone out. Changing the carousel afterwards does not change a post already sent; sending it again makes a new post with its own copy.
- The copies stay until the carousel is deleted.

If Buffer refuses (a wrong key, a paused or disconnected account, a picture it cannot fetch), the dialog shows Buffer's own message. Instagram personal profiles only allow Buffer's notification publishing; Frames asks for automatic publishing, so for those Buffer may refuse the post. Tested against a stand-in for Buffer's API that answers as its documentation describes, not yet against Buffer itself.

Posting to Instagram directly, without Buffer, is not available yet ([issue #489](https://github.com/trentnbauer/Frames/issues/489)).
