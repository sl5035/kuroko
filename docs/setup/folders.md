# Adding a folder

Kuroko reads the Markdown, text and PDF files of a folder on this Mac that you add, and of the folders inside it. It only reads: it never writes to the folder, moves a file or opens one in another app.

**What was run.** The connector is tested on folders its tests make, and the app's dialog and panel by their unit tests. It has **not yet been run in the installed, signed app**: macOS's question about a protected folder, a PDF read by the signed app, a file that iCloud Drive took off this Mac and Show in Finder are the owner's check by hand, which [desktop.md](../desktop.md#what-has-been-run-by-hand) lists.

## Add a folder

The app's setup guide adds one as well: choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **A folder**. In Settings:

1. In Settings, Sources, under **Add a source**, choose **A folder**. A name is optional: without one the account is named after the folder.
2. Press **Choose a folder…** and choose it in the dialog that opens. The dialog is macOS's own, opened by the app: no window of Kuroko's ever names a path.
3. Kuroko checks the folder, then offers what to read: the whole folder, or for a large one its parts (below). How far back offers only **Everything**: a folder is read whole.
4. Save the choice. The first read begins at once.

**macOS may ask whether Kuroko may read the folder,** naming Kuroko, when it is in one of the six places it protects: Documents, Desktop, Downloads, iCloud Drive or another file provider, a removable volume and a network volume. Each has its sentence in the app: "Kuroko reads the folders you add here, to answer from the files in them." If it may not, the folder's row says so: allow it under **System Settings → Privacy & Security → Files & Folders**, then press **Check the folder**. A `pnpm kuroko` command that starts a core of its own reads the folder as the terminal does, so macOS asks about the terminal app there, not about Kuroko ([command-line.md](../command-line.md)).

## What Kuroko reads

- **Files whose name ends in `.md`, `.markdown`, `.txt` or `.pdf`,** in any letter case, in the folder and in the folders inside it, 32 levels down at most.
- **A file is one document:** its title is its name without the extension, its address is the file's own, and its text is the file's, front matter and all. No author is read.
- **Text and Markdown** up to 2,097,152 bytes. They are read as UTF-8, and a file that is not valid UTF-8 as Windows-1252. **A UTF-16 file is read only with its byte order mark:** one without it is taken for a binary file, as is any file with a zero byte in its first 8,192 bytes, and is not read. Windows line ends become plain ones.
- **PDFs** up to 52,428,800 bytes, page by page, in a thread of their own (below). A word that a line's end broke with a hyphen is joined again, and a key such as `QRT-5010` broken at its own hyphen stays whole. A PDF with fewer than 20 characters of text a page on average, such as a scan, is not read: nothing reads text off a picture.
- **How often:** in full when Kuroko starts, when the Mac wakes and every 10 minutes, and 2 seconds after the folder changes, 15 seconds after the first change at the latest. A scan reads again only the files that changed and those it could not read for a passing reason (below), and one that finds nothing changed writes nothing.

## What it skips

- Folders and files whose name starts with a dot, `node_modules`, and the packages that the Finder shows as one item (`.app`, `.bundle`, `.framework`, `.photoslibrary`, `.xcodeproj`, `.xcworkspace`, `.rtfd`, `.pages`, `.numbers`, `.key`, `.sparsebundle`). Folders named `Library`, `build`, `dist`, `target`, `venv` or `__pycache__` are read like any other.
- A drawing that Excalidraw keeps as Markdown (`.excalidraw.md`), a link, which is never followed, a volume mounted inside the folder, and anything deeper than 32 folders.
- **A folder Kuroko may not enter** is skipped, and what was read of it stays as it was: nothing in it is taken for deleted.
- A second name of one file, a hard link, is read once.
- **A file that iCloud Drive or another file provider keeps only in the cloud** ("Remove Download") is not read, and Kuroko never downloads it: it counts among the items that could not be read until its content is on this Mac again. A file read before and then taken off this Mac unchanged stays as it was read.

| A file that is not read | Why | Tried again |
|---|---|---|
| `too_large` | Text over 2,097,152 bytes, a PDF over 52,428,800, or a PDF past the thread's memory or past 4,000,000 characters of text | Once it changes |
| `binary` | No byte order mark and a zero byte in its first 8,192 bytes | Once it changes |
| `encrypted`, `unreadable`, `no_text` | A PDF with a password, one the parser refused, one with almost no text | Once it changes |
| `timeout` | A PDF that took more than 30 seconds | Once it changes |
| `not_downloaded` | Its content is not on this Mac | At every scan |
| `denied`, `read_error` | macOS refused to open it, or opening or reading it failed | At every scan |
| `no_worker`, `worker_exited` | No thread was there to read the PDF, or the thread ended without an answer | At every scan |

## A PDF

- **Each PDF is read in a thread of Kuroko's core, one at a time,** within three bounds: 30 seconds, a heap of 256 MB, and 1 GiB of growth of the core's memory while it is read. The last bound is there because a PDF's streams are decoded into memory the heap does not count: a PDF of 1 MB whose stream inflates to 1 GB took the core past 2 GB before the bound existed. A PDF past any bound is recorded as not read, the thread is ended, and the next PDF is read in a new one. In that thread `fetch`, `WebSocket` and `EventSource` throw, and the parser uses no other way to the network.
- The text of its pages is at most 4,000,000 characters, counted in the thread, so a longer one never reaches the rest of the core.
- A PDF that was read is parsed again when its content changed, when it was renamed or moved inside the folder, or when it comes back after it could not be read or was hidden: one that was only saved again is not.

## A large folder

- **Past 50,000 files to read, or 200,000 names met in its folders, a folder is not read whole.** Its check offers its own files, those directly in it, and each folder directly inside it, as parts that you choose and that are read each on its own. A folder that is read whole and then grows past that stops with "The folder holds more than 50,000 files to read". Nothing in it is read or erased from then on: what it read stays in search and answers, files deleted since included, until you remove it and add it again, which reads every file again under its parts.
- **A folder stays read whole, or in parts, as it was first set up.** Kuroko refuses to set a folder read whole to read its parts, and one read in parts to read it whole: each way reads every file under ids of its own, and what the other way read would stay, out of reach of a deletion in the folder. Where its check offers only the other way, Choose what to read says so in place of its list. Remove it and add it again.
- A part is found by its folder's identity on the disk, so renaming that folder keeps it, and its files keep their answers.
- **A file moved from one part to another** is removed from the one and read as a new file in the other: an answer that cited it loses those lines.
- A part whose folder is deleted, or renamed to a name that starts with a dot, goes as its files would. A part that holds more than 50,000 files to read by itself is not read, and what it read before stays, files deleted since included, until you remove the folder.

## What leaves your Mac because of it

- **To the folder:** nothing. Kuroko writes nothing to it, moves nothing and opens no file with another app.
- **To your model providers:** a file is cut into chunks like any other source's item. Its title and text go to the embedding provider, and to the model that reads facts when a reading of it is asked for. Each chunk of it also goes alone, its title and text and nothing else, to the model that serves Reading for search, which lists what the chunk settles, and those sentences go to the embedding provider. When a question finds its excerpts, they go to the answer model, each line opened with the day it was first written, and with each line that model writes that names a source, to the model that checks the line ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)). Its address, which holds your folder's path, goes to no model and into no log.
- **To the Finder:** Show in Finder on a cited file shows it, selected in its folder, and opens nothing.

## What a deletion in the folder does here

- **A file deleted or moved out of the folder is erased at the next scan:** every version of its text, with what search holds of it and the lines of any answer written from it. A row stays that says it existed, with nothing of what it said and nothing of its name.
- **More than 20 files gone at once, when they are also more than a fifth of what was read, are hidden first:** out of search at once, so that no new answer uses them, their text kept, and erased a day later if they are still gone. An answer already written from one keeps its words until then. One that comes back meanwhile is read again. So a large part of the folder moved away by mistake, or a disk that shows only part of itself, erases nothing on one scan's word.
- **A file renamed or moved inside the folder keeps its answers** (inside one part of a large folder), and so does one that an editor saves through a temporary file. A file put back from the Trash comes back as a newer version of itself.
- **The folder itself, renamed, moved or replaced by another of the same name, stops being read,** and nothing is erased. Its row says that its last run failed: `unavailable` while nothing is at that place, which a check then says as "Kuroko cannot find the folder", and `stream_gone` for another folder there. Remove it and add it again.
- **Removing the folder's account erases everything read through it,** though Kuroko's backups made before still hold it until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#settings)). Nothing changes in the folder.
