# Hero covers

The hero on watch.squargraph.com slides through the 5 latest VARTA releases. It updates by itself from the YouTube uploads feed, using each video's YouTube thumbnail as the cover.

To replace a cover by hand:

1. Add your image to this folder (landscape 16:9, 1920x1080 recommended, .webp or .jpg, under 400 KB). Use a simple file name, for example `my-video-cover.webp`.
2. Open `assets/data/covers.json` and add a line under `covers`. The key is the YouTube video ID (the part after `v=` in the video link) and the value is the file path:

```json
{
  "covers": {
    "dQw4w9WgXcQ": "/assets/covers/my-video-cover.webp"
  }
}
```

3. Commit to `main`. The site redeploys and that video uses your cover whenever it is one of the 5 latest releases.

Notes:
- Only files inside `/assets/covers/` are used. Names may contain letters, numbers, dots, dashes and underscores.
- If a file is missing or fails to load, the YouTube thumbnail is used instead.
- Covers only apply to videos that are already among the 5 latest uploads; the Watch button always opens that video.
