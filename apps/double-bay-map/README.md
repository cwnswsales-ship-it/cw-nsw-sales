# Double Bay commercial core: 3D map (standalone)

A self-contained page that maps every building in the Double Bay commercial
core in 3D: holding period, last sale, height controls and development
applications, with a building panel, filters, search, a tour of long-held
sites and owner exports. It runs entirely in the browser and needs no server.

## Opening it

- Double-click `index.html`, or
- put this folder on any static host (for example GitHub Pages) and open it there.

The folder holds **no data**. Load your exports through **Data → Upload**:

1. CityScope export (`.xls`) first: it builds the register of buildings.
2. RP Data property export (`.xlsx`): fills owners and adds newer sales.
3. RCA transactions export (`.xls`): confirms sales and adds positions.

The source is detected from each file, so the order is only a recommendation.
Conflicts and rows that cannot be placed go to **Review**; nothing is overwritten
silently. Re-importing the same file adds nothing.

## Where the data lives

Imported data is kept only in this browser (IndexedDB). Nothing is uploaded.
To move it to another computer or keep a backup, use **Data → Data file → Save**
and load that `.sqlite` file on the other machine. Do not commit data files to
this repository: it is public.

## Public layers

After the first CityScope import the browser fetches lot boundaries (NSW
Spatial Services) and LEP zoning, height, FSR and heritage (NSW Planning
Portal) for the core, then caches them for 30 days. If those services can't be
reached, buildings are placed approximately by street number and marked
**Approximate position**. The base map comes from OpenFreeMap, and the aerial
view from NSW Spatial Services and Esri imagery.

## Code

- `lib/dbay-core.js` is built from `doublebay/*.js` in the repository root
  (the same parser, importer and queries as the platform tab). Rebuild after
  changing those files: `node scripts/build-dbay-app.js`.
- `lib/` also holds MapLibre GL, sql.js and SheetJS, served locally.
- `src/` holds the app: `app.js` (map and UI), `sources.js` (public layers),
  `store.js` (IndexedDB), `sqljs-adapter.js` (the SQLite wrapper).
