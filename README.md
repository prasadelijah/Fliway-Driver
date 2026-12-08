# Run Sequencer (standalone)

Paste an FME run-sheet screenshot, then tap Run. You get the stop order for the scanner, the load order for the truck, ETAs and breaks, a printable driver sheet, and a link to send the driver.

- `index.html` is the manager tool. Open it in Chrome or Edge.
- `driver/` is the phone page drivers open from the link you send them.
- `data/` holds NZ roads and addresses (OpenStreetMap / LINZ), split into 10 regions. Only the region you choose is downloaded, and the browser keeps a copy.
- `ocr/` is the screen reader (Tesseract). It runs in the browser, so screenshots never leave the computer.

No login, no Claude, no cost. Runs are never stored online: each run lives only inside the link you send.

## Put it online (GitHub Pages, free)

1. Create a public repository, e.g. `run-sequencer`.
2. Upload everything in this folder. Keep the folders as they are.
3. Go to Settings → Pages → Source: "Deploy from a branch", branch `main`, folder `/ (root)`.
4. After a minute the tool is at `https://<your-username>.github.io/run-sequencer/`.

The pages ask search engines not to list them, so only people with the link will find them.

## Each branch

Settings → choose your **Branch region**, then type your **Depot** address. The browser remembers both.
