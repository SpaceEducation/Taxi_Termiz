# Uzbekistan places snapshot

Source: National Statistics Committee of the Republic of Uzbekistan, SIAT,
[Permanent population aged 3–5, table 2838](https://siat.stat.uz/data/2838/?lang=en),
indicator **2.01.02.3410**, last modified **2026-11-12**. The geographic
rows were extracted from the [versioned JSON response](https://api.siat.stat.uz/media/uploads/sdmx/sdmx_data_2838.json?v=1794566617264391589).
The source is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
This catalog is adapted from the source: population values and national aggregate
were removed, English/Uzbek whitespace was normalized, the missing space in
Yangiyo‘l shahri and Khanabad city was repaired, and IDs were prefixed. Toshkent
city's top-level row is also represented as a selectable place.

This is a **statistical grouping, not a complete or authoritative administrative
register**. It may omit city districts or smaller settlements, and the snapshot
can become outdated. It includes the 12 city districts actually present for
Toshkent; other city districts must not be assumed present. Table metadata calls
its classifier SOATO (MHOBT). Some English names are source translations and may
contain errors; they are aliases, not corrections of Uzbek names.

## Representation and maintenance

Each JSON region tuple is `[id, Uzbek name, English alias]`; place tuples have
the same shape. All 14 top-level rows and all 206 seven-digit geographic rows
from this table are included, plus the selectable Toshkent city place. The
service derives each place's region from the first four code digits. The source
row for Toshkent city has code `1726`, so `p1726` is its selectable city and
`r1726` is the enclosing top-level choice. They are distinct catalog IDs but
represent the same geographic entity. Termiz city `p1722401` and Termiz district
`p1722220` are distinct source rows.

IDs are fixed strings: `r` for a region or `p` for a place, followed by the
source code. They are ASCII and at most eight bytes, suitable as compact callback
components. Do not generate IDs from names, reorder indices, or silently reuse
an existing ID for another entity on updates. Source administrative codes can
change: future changes require an explicit compatibility/migration policy.

When updating, compare every code, name, parent and row count with the downloaded
source; review removals and changed meanings rather than blindly replacing IDs.
Preserve attribution, license, snapshot version, and this limitations notice.

## Offline API

Import from `../services/placeCatalog.js` in a module under this directory:

- `regions`: frozen array of `{ id, name }`.
- `getRegion(id)`: `{ id, name, aliases }`, or `undefined` if unknown.
- `getPlaces(regionId)`: frozen array of `{ id, name, regionId }`; unknown IDs
  return an empty array.
- `getPlace(id)`: `{ id, name, regionId, aliases }`, or `undefined` if unknown.

The `aliases` array includes the English table label (with normalized whitespace)
and, where applicable, the Uzbek label with ASCII apostrophes. Aliases need not
be unique and are not IDs. Lists and returned records are frozen. No network
access or external packages are used at runtime.