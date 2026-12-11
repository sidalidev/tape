# Changelog

## 0.5.0

**New**
- Download the video you are watching in one click, or with Alt+Shift+D, using your own browser session.
- Real qualities read from the video, with sizes. 1080p by default when offered.
- Subtitles in the video's own language, embedded in the file.
- Whole playlists and channels, one numbered file per video.
- Audio only, as an .m4a file.
- Cover picture, title, author and date inside the file.
- Choose the folder downloads go to.
- Plain video files downloaded in 16 pieces at once with aria2 (optional).

**Improved**
- Embedded players: the stream is requested the way the player asked for it.
- Every finished file is decoded at three points before it is called done.
- yt-dlp is kept up to date automatically, and Tape updates itself from signed releases.

**Known issues**
- Chromium browsers only (Brave, Chrome, Edge, Vivaldi, Opera, Arc). No Safari or Firefox yet.
- macOS and Linux only.
