import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { regions, getRegion, getPlaces, getPlace } from '../src/services/placeCatalog.js';

const snapshot = JSON.parse(readFileSync(new URL('../src/data/uzbekistan-places.json', import.meta.url), 'utf8'));

test('snapshot covers the 14 SIAT top-level geographies and all listed places', () => {
  const expectedCounts = {
    r1735: 17, r1703: 16, r1706: 13, r1708: 13, r1710: 16, r1712: 11,
    r1714: 12, r1718: 16, r1722: 15, r1724: 11, r1727: 22, r1730: 19,
    r1733: 13, r1726: 13
  };
  assert.equal(regions.length, 14);
  assert.equal(snapshot.places.length, 207);
  assert.deepEqual(new Set(regions.map(({ id }) => id)), new Set(Object.keys(expectedCounts)));
  for (const region of regions) {
    assert.deepEqual(Object.keys(region).sort(), ['id', 'name']);
    assert.equal(getPlaces(region.id).length, expectedCounts[region.id]);
  }
});

test('all IDs are distinct, compact ASCII callback components with resolvable parents', () => {
  const allIds = new Set();
  for (const region of regions) {
    assert.match(region.id, /^r\d{4}$/);
    assert.ok(Buffer.byteLength(region.id, 'utf8') <= 24);
    assert.ok(!allIds.has(region.id));
    allIds.add(region.id);
    assert.equal(getRegion(region.id).name, region.name);
    for (const place of getPlaces(region.id)) {
      assert.deepEqual(Object.keys(place).sort(), ['id', 'name', 'regionId']);
      assert.match(place.id, /^p(?:\d{4}|\d{7})$/);
      assert.ok(Buffer.byteLength(place.id, 'utf8') <= 24);
      assert.ok(!allIds.has(place.id), `duplicate ${place.id}`);
      allIds.add(place.id);
      assert.equal(place.regionId, region.id);
      assert.equal(place.id.slice(1, 5), region.id.slice(1));
      const lookup = getPlace(place.id);
      assert.equal(lookup.id, place.id);
      assert.equal(lookup.name, place.name);
      assert.equal(lookup.regionId, region.id);
      assert.ok(lookup.aliases.length > 0);
    }
  }
  assert.equal(allIds.size, 14 + 207);
});

test('source rows and aliases are represented without changing codes', () => {
  for (const [id, name, english] of snapshot.regions) {
    assert.equal(getRegion(id).name, name);
    assert.ok(getRegion(id).aliases.includes(english));
  }
  for (const [id, name, english] of snapshot.places) {
    const place = getPlace(id);
    assert.equal(place.name, name);
    assert.ok(place.aliases.includes(english));
    assert.ok(getPlaces(place.regionId).some((entry) => entry.id === id));
  }
  assert.ok(getPlace('p1722226').aliases.includes("Sho'rchi tumani"));
  assert.ok(getRegion('r1730').aliases.includes("Farg'ona viloyati"));
});

test('Termiz city and district and Toshkent city and region remain distinct choices', () => {
  assert.deepEqual(getPlace('p1722401'), {
    id: 'p1722401', name: 'Termiz shahri', regionId: 'r1722', aliases: ['Termiz city']
  });
  assert.equal(getPlace('p1722220').name, 'Termiz tumani');
  assert.equal(getPlace('p1726').name, 'Toshkent shahri');
  assert.equal(getPlace('p1726').regionId, 'r1726');
  assert.equal(getRegion('r1726').name, 'Toshkent shahri');
  assert.equal(getPlace('p1727265').regionId, 'r1727');
  assert.equal(getPlace('p1726292').name, 'Yangihayot tumani');
  assert.ok(getPlaces('r1726').some(({ id }) => id === 'p1726'));
});

test('unknown and invalid IDs cannot accidentally resolve', () => {
  for (const id of [undefined, null, '', '1726', 'r0000', 'p0000', '__proto__', 1726]) {
    assert.equal(getRegion(id), undefined);
    assert.equal(getPlace(id), undefined);
    assert.deepEqual(getPlaces(id), []);
  }
  assert.equal(getPlace('r1726'), undefined);
  assert.equal(getRegion('p1726'), undefined);
});

test('callers cannot mutate shared catalog data', () => {
  assert.throws(() => regions.push({}), TypeError);
  assert.throws(() => { regions[0].name = 'changed'; }, TypeError);
  assert.throws(() => getPlaces('r1722').pop(), TypeError);
  assert.throws(() => { getPlaces('r1722')[0].name = 'changed'; }, TypeError);
  assert.throws(() => getPlace('p1722401').aliases.push('changed'), TypeError);
  assert.throws(() => { getRegion('r1722').name = 'changed'; }, TypeError);
  assert.throws(() => getPlaces('missing').push({}), TypeError);
  assert.equal(getPlace('p1722401').name, 'Termiz shahri');
});