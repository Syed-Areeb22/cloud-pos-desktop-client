# cloud-pos-desktop-client

SBS POS (Electron). Offline-first POS screen. Sales save locally first and sync to the cloud when online.

## Run
```
npm install
npm start
```

## Build Windows installer (.exe)
```
npm run build
```
The installer appears in `dist/`.

## Keys
F2 search/scan, F4 hold bill, F7 recent bills, F8 cash, F9 card, F10 multi-pay, F11 credit sale.

## Notes
- Click the Online pill to simulate offline mode.
- Settings button: server URL, Connector client id/secret, cashier login. Until connected, the app runs in demo mode.
- Catalog and customers are pulled from the cloud (Connector API) and cached locally for offline use.
- Data (held bills, pending queue, invoice counter, stock) is stored in `pos-data.json` in the app's userData folder.
- Receipt printing: Settings > Receipt printer. Choose the printer, the design (POS receipt or the cloud invoice layout) and whether to show the print preview or print directly.
