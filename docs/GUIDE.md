# Settee user guide

Everything Settee does, and every key. New here? Start with the [README](../README.md).

- [Remote control](#remote-control)
- [TV guide](#tv-guide)
- [Pause and rewind](#pause-and-rewind)
- [Instant replay](#instant-replay)
- [Picture-in-picture and side by side](#picture-in-picture-and-side-by-side)
- [Subtitles](#subtitles)
- [Parental lock and age ratings](#parental-lock-and-age-ratings)
- [Channels, radio and picture](#channels-radio-and-picture)
- [Settings](#settings)
- [Troubleshooting](#troubleshooting)

## Remote control

### SolarCell remote (comes with the Frame), D-pad only

| Key | In channel list | While watching |
|---|---|---|
| Up / Down | Move | Channel strip: browse what's on, OK watches, Back stays. With the player bar up: move between its rows (play controls, progress bar, icons) |
| CH rocker | Page | Next / previous channel |
| **OK** | Watch channel | **Player bar** with ⏯ selected, so OK again pauses / plays; **hold OK: guide** |
| **Left** | **TV guide** | **Open channel list** (with the player bar up: move back along it, or between buttons) |
| **Right** | **Close the list** | Show the player bar (with it up: move along it, or between buttons) |
| Play/Pause | Watch the highlighted channel (if nothing is playing) | Pause / resume |
| Back | Back to TV | Hide player bar or banner; press twice to exit |

For number entry and the colour shortcuts below, press the remote's **123 / colour** button to bring up the on-screen keypad.

### Full remote / on-screen keypad

| Key | In channel list | While watching |
|---|---|---|
| Up / Down | Move | Channel strip: browse what's on, OK watches, Back stays. With the player bar up: move between its rows (play controls, progress bar, icons) |
| CH+ / CH− | Page | Next / previous channel |
| OK | Watch channel | Player bar (hold: TV guide) |
| Left | TV guide | Open list |
| Right | Close the list | Player bar (Settings is its ⚙) |
| Guide key / hold OK | TV guide | TV guide |
| Subtitle (CC) | Subtitles on/off | Same |
| Play/Pause | Watch the highlighted channel (if nothing is playing) | Pause / resume |
| 0–9 | Go to channel number | Go to channel number |
| Info | Show banner | Show/hide banner |
| PRE-CH | Previous channel | Previous channel |
| Back | Back to video (or exit) | Hide player bar or banner; press twice to exit |
| Red | Tuner settings | Instant replay (last 10 s) |
| Green | Next audio track (e.g. audio description) | Same; with two pictures: swap the sound (side by side) or swap the pictures |
| Yellow | Add/remove favourite | Same |
| Blue | Next list: TV channels / favourites / radio / recent (empty ones skipped) | Same |
| Stop | Stop playback, free tuner | Same |

## TV guide

![The TV guide in its grid view](images/guide.jpg)

Listings come from SiliconDust's XMLTV service, which is free for every HDHomeRun owner for a few days ahead (2 or 3 at the time of writing; 14 days with their DVR guide subscription). The app downloads them about once a day, at a random time as SiliconDust asks, and keeps a copy on the TV. If a download fails, the copy on the TV carries on and the app tries again later. Channels are matched by number, then by name. If the guide stays empty, Settings → Tuner & advanced → Stream info shows the reason.

### Tabs

**Channels** and **Favourites** show the same channels as the channel list. **On tonight** picks out what's starting soon, films, sport and new episodes. **Genres** sorts programmes by kind, on now first and then later by day. **Search** finds them by title. Up from the top of the listings reaches the tabs, Left/Right switch between them, and Down goes back in.

### Grid view

The usual view: six channels by two hours. Blue, or the **Now / Grid** button beside Search, switches between it and the list, and the choice is remembered (also Settings → Appearance → TV guide view). Left/Right move through programmes and on into later times, ⏪/⏩ jump an hour, the CH rocker pages, and Back returns to now, then to the top, then closes.

### List view

Up/Down move through channels, Right opens the highlighted channel's schedule (Up/Down then pick a programme to read about), Left or Back returns to the channels, the CH rocker pages, OK watches that channel, Back again closes. OK on a *later* programme sets a reminder (a bell shows); OK again removes it. Up from the top of the list reaches the tabs: Left/Right switch between **Channels**, **Favourites** (passed over while you have none), **On tonight**, **Genres** and **Search**, and Down goes back into the list. In Genres, Down reaches the row of genres: Left/Right pick one, Down again goes into its programmes. In Search, OK on the box opens the TV's keyboard; titles are matched from the start of any word.

### Reminders

Press OK on a later programme to set one. Reminders only work while the app is open on screen. A minute before the programme starts, a card offers OK to watch or Back to dismiss; Settings → Channels & guide → Reminders lists them (OK removes one) and can switch channel automatically instead.

## Pause and rewind

![The player bar](images/player-bar.jpg)

OK shows the player bar, laid out as streaming apps do, with ⏯ selected among the play controls in the middle (↺ replay, ⏪ −10 s, ⏯, ⏩ +30 s, ● Live), so OK again pauses. Paused, the bar stays up until Back or play.

**Up** selects the progress bar itself (it glows): **Left/Right** slide a marker along it in 5-second steps (holding speeds it up to 10 s, then 30 s); once the marker rests, the picture jumps there and holds still; **OK** plays on from it (even if you were paused), **Back** goes back to where you were. The −10 s / +30 s buttons jump at once.

**Up** again goes to the icons at the top right (subtitles, picture in picture, side by side, More ⋯, Settings ⚙). A second picture can't be started while paused: press play first. The selected button's name shows under it.

Resuming is instant: the TV just carries on with the same stream, which the app's service holds for it while paused. While paused with the bar hidden, any arrow or Back just brings the bar back. The remote's ⏪/⏩ keys always rewind 10 s / forward 30 s; going past live returns to live. **Hold OK** to open the guide.

The bar spans the programme you're watching (start to end time from the guide, or a 30-minute slot without guide data): the **theme's accent colour** is what you've watched, **grey** is kept and ahead of you (it ends at live), the faint part isn't kept, and the dot is where you are (it glows when the bar is selected); paused, the PAUSED badge says how far behind live you are.

How it works: a small background service inside the app owns the tuner connection. While you watch live, it passes the stream straight to the TV's player, so channel changes stay fast, and cuts it into 2-second segments in memory. When you pause or rewind, it starts recording and the player switches to the recording, with a 2–4 s spinner when you resume. After that, moving around in the recording is instant.

### What is kept, and where

**Rewind setting** (Settings → Rewind & replay → **Mode**; *Always* needs Save to: USB stick):

| Setting | What is kept | Where |
|---|---|---|
| **Smart** (default) | You can always go back 30 s: held in RAM only while it plays, like any video player's buffer; nothing is written to the TV's storage. Pausing or going back further records from that moment until you're back at live | Where **Save to** says: USB stick (default), TV storage, or Don't save. Deleted when you're back at live. With nothing to save to, only the last 30 s are kept, so a longer pause picks up 30 s behind live |
| **Always (USB)** | Everything since you tuned, up to 2 hours, saved | USB stick only; without a stick it behaves like Smart |
| **Off** | Nothing saved | Plays straight from the tuner; HD channels still pass through the app for their sound, so a pause keeps only the last 30 s |

### Storage and wear

The last 30 s are held in RAM (the TV's working memory), like any video player's buffer: RAM doesn't wear out with writing, and it's freed when you change channel or leave the app. Only *saved* recordings, from a pause or a longer rewind, are written to flash storage, which does wear: wherever you choose under Settings → Rewind & replay → **Save to**: **USB stick** (the default; with no stick, nothing is saved), **TV storage** (the TV's own flash, with the warning and limits below), or **Don't save** (only the last 30 s, never saved). The choice is followed exactly: the app never falls back from a missing USB stick to the TV's storage. Each option says whether it's available (stick found and its free space; the TV's free space, or why its storage can't be used).

**Recording to**, at the top of the menu, shows what's in use right now, and a message appears when a USB stick is plugged in or taken out while watching.

Safety rails for TV storage: at most what you choose under *Most kept on the TV* (1, 2 or 4 GB; 2 GB, about half an hour of HD, by default; Settings shows the TV's free space and only offers sizes that fit, and greys the option out if the storage is too full or reports heavy wear), the TV's own storage keeps a 2 GB reserve, the buffer uses at most half its free space, at most 4 GB a day is written to it, and it's switched off if the storage reports high wear.

The recording is deleted on channel change and when you leave the app, and the service stops itself (freeing the tuner) if the app goes quiet for 45 s. It listens only on the TV itself (127.0.0.1), except for the phone-setup page while its QR code is on screen, and only connects to tuners on your home network. It makes no internet connections of its own.

A USB stick in the TV or its One Connect box is recommended (HD rewind needs about 3 MB/s of write speed, twice that with both pictures of side by side paused; an ordinary stick measured 11.5 MB/s).

**If rewind or subtitles don't work on your TV:** they rely on a small background service inside the app, and not every TV allows apps to run one. If the TV refuses, the app plays straight from the tuner instead (no pause, rewind or Freeview subtitles), and Settings → Tuner & advanced → Stream info says why.

## Instant replay

Red, or ↺ on the player bar, plays the last 10 seconds again. It needs Rewind on Smart or Always (with Off it still works on HD channels, which pass through the app for their sound, from the last 30 s). It plays at half speed without sound: the TV's player has no slow motion for live streams, so the app's service stretches the replay's timestamps instead. While it plays, a card at the top left shows its progress with **Again**, the **speed** (½, ¼, or normal with sound; the choice is remembered), **Live** and **Exit replay** (Left/Right and OK; Back exits). Settings → Rewind & replay → *Replay in slow motion* turns slow motion off.

## Picture-in-picture and side by side

![Two channels side by side](images/side-by-side.jpg)

Choose the **side by side** icon at the top right of the player bar (OK, Up, Up): it opens with your previous channel (or the next one) on the right and a row of channels at the top to change it. More (⋯) → Side by side lets you pick the channel first instead. For picture in picture, press OK, Up, Up, and choose the **picture-in-picture** icon at the top right of the player bar, then pick the channel for the small picture (the same button closes it). It plays in the bottom-right corner, or beside this channel, side by side. The **primary** picture has the sound (its subtitles follow the CC setting); the **secondary** always shows Freeview subtitles. **Green** swaps which is primary.

Side by side has two layouts: **70/30 Hero** (the default: a large left picture, and a smaller right one with its subtitles on a card underneath) and **50/50 Equal**. Switch with the **Layout** icon on a picture's bar, or in Settings → Appearance.

### Controls, side by side

Side by side, **Left/Right select a picture** (outlined); **Up** opens the row of channels for that picture at the top (Down, or choosing a channel, goes back to the pictures); **OK** or **Down** shows its own player bar underneath (Left/Right still switch pictures), and **Up** from there also opens the channel row, and **Down** goes into its play controls (−10 s, Pause/Play, +30 s, Live), laid out like the main bar; names show on the selected one. **Up** goes to that picture's **progress line** (the programme, with the part kept shaded, as on the main bar), and Up again to the icons at the top right: Subtitles or **Audio here**, **Layout**, **Channels**, **Swap sides** and **Settings**.

On the line, Left/Right move a marker (5 s steps, faster when held), the picture shows that moment once you stop, **OK** plays from it and **Back** puts it back as it was. Up from the icons leaves the bar's controls.

*Channels* and *Settings* open a row of tiles in the space above the pictures (channels for that picture; subtitles, style, size, audio track, swap sides, picture-in-picture, all settings); Down goes back to the bar, and choosing a channel lands there too.

When a picture loses the sound it restarts a few seconds back without it (switching sound mid-play stalls the TV's player).

CH+/−, Play/Pause and ⏪/⏩ (−10 s / +30 s) act on the selected picture.

**Back** asks which picture to keep full screen: the two choices sit over their pictures, so Left/Right point at the one to keep, and the one that would close dims; Back again stays side by side. Keeping the second picture takes over its stream, so it doesn't tune again.

The second picture rewinds and pauses like the main one: the last 30 s are in memory, and once it's paused or behind live it's saved from that moment where **Save to** says, until it has been back at live for 30 s. When both pictures are saved to the same place they share its room (each gets half of what one would), and the TV storage daily limit counts both. *Always* only ever records the main picture. In picture-in-picture Green swaps the two pictures.

It uses the tuner's second tuner, so nothing else (another TV, a recording) can use the tuner meanwhile, and it needs Samsung's in-app Multi View, from Tizen 7.0 (2023 TVs) on; on older TVs the icons don't appear and More shows the options greyed out.

## Subtitles

Freeview subtitles are DVB *bitmap* subtitles (pictures of text, not text), and the TV's app player doesn't show them. So the app's rewind service, which already receives the stream, also decodes them on the TV and the app draws them over the picture in sync, including while paused or watching back. Turn them on with the **Subtitles** button on the player bar, **Settings → Subtitles** or the **CC** key; the setting is remembered. They need **Rewind** on **Smart** (the default) or **Always**; with Rewind **Off**, SD channels fall back to whatever text subtitles the TV's player offers, which for Freeview is usually none. If a channel carries no subtitles you'll see "No subtitles on <channel>". The lines are placed where the broadcaster put them, scaled for the picture shape, and lifted clear of the player bar and channel banner. No extra tuner is used.

**Subtitle style.** Settings → Subtitles → **Style**: *Restyled* (default) replaces the broadcaster's hard black block with a rounded, see-through dark box per line, drawn at twice the resolution with smoothed edges and a soft shadow. Speaker colours are kept, and every colour stays well above 7:1 contrast on the box. *Original* shows them exactly as broadcast. **Size**: Smaller, Standard or Larger.

## Parental lock and age ratings

Settings → Parental lock: choose a level and a 4-digit PIN. A programme rated at that level or above shows a lock screen instead of the picture until the PIN is entered (then it stays open until it ends; rewinding back into it after it ended isn't allowed); CH still changes channel. A locked programme starting in the second picture closes it. After 5 wrong PINs each further try waits (1 minute, then longer). Ratings come from the guide or TMDB, so **unrated programmes are not blocked**: with a TMDB key far more programmes have a rating. Changing the lock needs the PIN. Forgotten PIN: reinstall the app (this also clears its other settings).

### Age ratings

Shown as a small label (such as PG or 15) in the guide, banner and player bar. SiliconDust's guide data rarely carries them, so the app can look them up on TMDB (The Movie Database): UK certificate first, US rating if there's no UK one, and only on an exact title match (for series, a British one first), so a wrong rating is rare though two programmes with the same title can still be mixed up. Titles with no Latin letters aren't looked up. Films in the guide are looked up in the background; series when they're on screen; news, sport and shopping never. Results are kept on the TV for 30 days, then deleted; removing the key deletes them all.

TMDB's free keys are for **non-commercial use** under [its terms](https://www.themoviedb.org/api-terms-of-use); if you use Settee commercially, don't add a key without TMDB's agreement. It needs a free TMDB API key (themoviedb.org → Settings → API).

Easiest: Settings → Parental lock → **Better age ratings (TMDB)** → **Set up with your phone**, scan the QR code and paste the key on the page that opens. That page exists only while the code is on screen (5 minutes), only answers devices on your home network, needs the random code in its address, and closes after one save. You can also type the key on that screen, or, for a private build for yourself, put it in `app/js/keys.local.js` (git-ignored; see the comment in `app/js/keys.js`) and package with `scripts/package.sh --allow-keys` (written as `dist/Settee-keys.wgt`, with no checksum) or `./build.sh`. Never put a key in `keys.js` itself, and never share a package with a key in it.

Settings → Tuner & advanced → Stream info shows how many ratings came from each source. This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.

## Channels, radio and picture

![The channel list](images/channel-list.jpg)

**Lists.** TV channels, radio, favourites and recently watched each have their own list. Up from the first channel highlights the list's heading, then Left/Right switch (or press Blue).

**HD and SD copies listed once**: BBC One and BBC One HD (and the other pairs) show as one channel in the SD channel's place, playing HD. Settings → Picture & sound → **HD channels** picks HD, SD or Show both; More (⋯) → *Watch in SD/HD* changes one channel and remembers it. Pairs are matched by name, or by identical schedules when the names differ (BBC ONE S East / BBC ONE SE HD)

**Quick start** (Settings → Picture & sound, on by default). The TV's player won't start until it holds 4 s of programme, which normally means about 5 s of black after a channel change. With Quick start, SD channels start moving after about a second: the first few seconds play gently slowed with no sound while the player fills up, then ease into normal speed. HD channels start the normal way.

**Steady HD picture** (Settings → Picture & sound, on by default). Freeview HD channels switch between 1080i and 1080p during programmes, and a TV's player can show the picture at half its height for a moment when they do. The app's service describes both in one form as the stream passes through, so the player never sees a change; the picture data itself isn't touched. Settings → Tuner & advanced → Stream info counts the switches.

- **Two tuners.** Two screens can watch at once, or one can watch while something else records. The app lets go of its tuner when you leave it, press power (Art Mode), or choose *Stop watching*.
- **Freeview SD and HD both play natively.** The TV has its own DVB-T2 decoders, so MPEG-2, H.264, AAC and E-AC3 are no problem.
- **No transcoding** on the CONNECT range, so that setting is hidden.
- **Picture shape** defaults to 16:9. UK broadcasts squeeze widescreen into 720×576 (SD) or 1440×1080 (many HD channels), which would otherwise look 4:3. Use **Settings → Picture & sound → Picture shape** to choose between 16:9, Auto (as broadcast) and 4:3. The choice is remembered.
- **Radio** plays with a now-playing screen. Stations are recognised from the tuner, the guide ("Audio" programmes) or the TV's player finding no picture; switch the list to Radio from its heading (Up from the first channel, then Left/Right).
- **Network:** the tuner is Ethernet-only and sends each channel at its full broadcast bitrate. If the TV is on Wi-Fi and HD stutters, use a cable to the TV (or to its One Connect box, if yours has one).
- **Update the tuner's firmware** first, from the HDHomeRun app or `http://<tuner-ip>/`.

## Settings

![Settings, with the live picture in a preview](images/themes.jpg)

The ⚙ button at the top right of the player bar opens Settings, which fills the screen, with sections on the left, the chosen section's options on the right and the live picture still playing in a preview: *Now watching* (the same as More), *Appearance* (theme, side by side layout, guide view), *Subtitles*, *Picture & sound* (picture shape, audio track, quick start, HD channels), *Rewind & replay* (what it's recording to, mode, Save to with Most kept on the TV, slow-motion replay), *Channels & guide* (which channels the list shows, when the app opens, reminders, hidden channels), *Parental lock* (level, PIN, TMDB key for better ratings) and *Tuner & advanced* (signal & tuners, scan for channels, tuner settings, stream info, stop watching to free the tuner, About & legal). Up/Down pick a section, Right or OK goes into its options, and Left returns to the sections; Back goes up a level, then closes Settings. Each row shows its current value.

**More** (⋯ on the player bar) holds things to do with the channel you're watching: add to favourites, previous channel, restart the programme (when it's all in the recording), watch in SD or HD (channels with both), picture in picture or side by side (and, while a second picture is up, swap or close it), a sleep timer, and hiding the channel. It is the *Now watching* section of Settings.

**Themes:** Warm Espresso (the default: dark roasted browns and copper), Lamplight (deep teal and warm white), Settee Classic, Warm Frame + Glass, Settee Dark, OLED Cinema, Nordic Sage and Broadcast Navy.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| "All tuners are in use" | Both CONNECT DUO tuners are busy (another TV, phone or recording). Settings → Tuner & advanced → Signal & tuners shows which devices have them. Stop one, or use Settings → Tuner & advanced → Stop watching in this app. |
| Channels missing or moved (e.g. after a Freeview retune) | Settings → Tuner & advanced → **Scan for channels**. The tuner rescans (a few minutes; this TV stops playing meanwhile and other devices using the tuner may be interrupted), then the list and guide reload and the app goes back to your channel. Favourites are kept. |
| Channels slow to change | Settings → Tuner & advanced → **Stream info** shows, for the last change, when the tuner sent its first data, when the first picture reached the player, when the player was ready and when the picture started moving (seconds from the key press). Tuning itself takes the tuner about 0.5–1.5 s. The TV's player won't start until it holds 4 s of programme (Samsung's minimum; it ignores requests for less), and a new channel only arrives in real time, so about 5 s is the floor (Quick start gets SD channels moving after about a second). When the app starts, it plays the last channel straight from the tuner using the channel list saved last time while the rewind service starts, then moves over to the service a few seconds later without a visible gap (using the other tuner briefly). Stream info shows the start-up times. |
| Picture breaks up | Settings → Tuner & advanced → Signal & tuners. Quality under about 80%, or symbol quality under 100%, points to the aerial, its cable or connections. |
| Spinner then "Could not play" | Weak signal on that multiplex (check signal in the HDHomeRun app), or a format the TV won't decode. |
| Picture stutters on Wi-Fi | HD channels need a steady several Mbit/s. Use a cable to the TV (or its One Connect box) if you can. |
| Install fails with certificate error | The TV's DUID isn't in your distributor certificate, or the app was previously installed with a different certificate (uninstall it first). |
| `sdb connect` fails | Developer Mode IP must be the computer's current IP; restart the TV after changing it. |
| Tuner not found automatically | The setup screen opens on its own; enter the IP (later: Settings → Tuner & advanced → Tuner settings). Cloud discovery needs the TV and tuner behind the same public IP. |

A **Stream quality** button appears under Tuner settings only on HDHomeRun EXTEND models (HDTC-*), the only ones that can transcode.
