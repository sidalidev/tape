# Tape

Keep the video you are watching. One click, from your own browser.

Tape is a browser extension with a small local helper. When you click it, the helper downloads
the video with [yt-dlp](https://github.com/yt-dlp/yt-dlp), using your browser's own session.
No built-in browser, no second login, no captcha: Tape sees exactly what you see in your tab.

![Tape panel](docs/panel.png)

![The Save button Tape draws on a video](docs/video-button.png)

## What it does

- **One click or one shortcut.** `⌥⇧D` (Alt+Shift+D) downloads the video in the current tab.
  `⌥⇧G` opens the panel.
- **Right-click to save.** Right-click a video, or a link to one (a search result, a
  thumbnail), and pick Tape: the video, or its audio only.
- **A Save button on the video.** Point at a video and a small Save button shows in its
  corner: Video or Audio. It follows the download and tells you when it is saved. One switch in
  the panel turns it off.
- **Real qualities.** The panel reads what the video actually offers (1080p, 720p, ...) with
  the size of each, before you download.
- **Subtitles in the video's own language**, embedded in the file. Real subtitles first,
  otherwise the original-language automatic captions. Can be turned off.
- **Works beyond the sites yt-dlp knows.** Tape notes the video streams your tab plays,
  including embedded players, and falls back to them when the page itself is not supported.
- **Fast.** Servers that cap each connection are downloaded in 16 pieces at once (with
  [aria2](https://aria2.github.io), optional).
- **Whole playlists and channels**, one numbered file per video in one folder. A private or
  removed video is skipped, the rest still downloads, and running it again only fetches what
  is new. A YouTube Mix never ends, so Tape saves the video you are on.
- **Cover and details inside the file**: thumbnail, title, author, date.
- **Your folder**: `~/Downloads/Tape` by default, any folder you pick from the panel. Only finished files land there.
- **Trim or crop** a finished download in one click with [Snip](https://github.com/sidalidev/snip), its companion Mac app.
- **Audio only** when you just want the sound, as an `.m4a`.
- **Subtitles only** when you just want the text, as an `.srt`, when the site offers them.
- **Plays everywhere.** At equal resolution, H.264 video and AAC audio in an MP4.
- **Clear status.** Progress, speed, time left, and when something fails, the exact reason
  with a "Copy error" button.
- **Stays working.** yt-dlp is updated daily in the background, and right away when a site
  change breaks it. Tape updates itself from this repository's releases.

## Install

Paste this in Terminal (macOS or Linux):

```sh
curl -fsSL https://raw.githubusercontent.com/sidalidev/tape/main/get.sh | sh
```

It installs what Tape needs (`node`, `yt-dlp`, `ffmpeg`, and `aria2` for speed; on a Mac it
offers to do it with Homebrew), downloads the latest release, **checks its signature**, and
registers the helper with your Chromium browsers (Brave, Chrome, Edge, Vivaldi, Opera, Arc).

Then one step in your browser, which the installer walks you through and opens for you:

1. On the extensions page, turn on **Developer mode**.
2. Click **Load unpacked** and pick the folder the installer copied to your clipboard
   (`Cmd+Shift+G`, paste, Enter).

That's it. Tape then **updates itself** from signed releases, and keeps yt-dlp current.

The first download asks your system for access to the browser's cookie store ("Safe Storage"
on macOS). Allow it: this is how Tape uses your session. Videos go to `~/Downloads/Tape`,
or the folder you choose in the panel.

Tape is not on the Chrome Web Store, whose policy forbids extensions that download from
YouTube. Installing from this repository also keeps the extension and its helper in step.

<details>
<summary>Install from a clone instead</summary>

```sh
git clone https://github.com/sidalidev/tape.git ~/Tape
cd ~/Tape
./install.sh
```

Then load `~/Tape/extension` as above.
</details>

## Privacy

Tape has no account, no analytics and no server. See [PRIVACY.md](PRIVACY.md) for the full
list of what leaves your computer.

## What Tape does not do

- It does not break DRM. Protected streams (paid streaming services) are out of scope.
- It does not run in the cloud or share anything you download.

Only download what you have the right to keep. See also [NON_GOALS.md](NON_GOALS.md).

## Uninstall

```sh
sh ~/Library/Application\ Support/Tape/app/uninstall.sh   # Linux: ~/.local/share/tape/app/uninstall.sh
```

Then remove the extension from your browser. Your videos stay in `~/Downloads/Tape`.

## Troubleshooting

- **"The Tape helper is not installed"**: run `./install.sh` again, then reopen the panel.
- **A download fails**: click **Copy error** and paste it into an issue.
- Logs: `~/Library/Logs/Tape.log` on macOS, `~/.local/share/tape/tape.log` on Linux.

## License

MIT. yt-dlp and ffmpeg are separate projects with their own licenses.

## Security

Signed updates, no third-party audit. See [SECURITY.md](SECURITY.md).
