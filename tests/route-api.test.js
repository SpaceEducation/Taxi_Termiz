import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import Route from '../src/models/Route.js';
import routeRoutes from '../src/routes/routeRoutes.js';

test('GET routes excludes coordinate-free point routes and preserves existing route response', async (t) => {
  const pointRoute = {
    _id: 'point-route-id',
    name: 'Point route without coordinates',
    kind: 'point_to_point',
    orderedStops: [{ name: 'A', order: 0 }, { name: 'B', order: 1 }],
    coordinates: [],
    isActive: true
  };
  const regularRoute = {
    _id: 'regular-route-id',
    name: 'Legacy route',
    orderedStops: [
      { name: 'Second stop', latitude: 38.1, longitude: 67.2, order: 2 },
      { name: 'First stop', latitude: 38.0, longitude: 67.1, order: 1 }
    ],
    coordinates: [[38.0, 67.1], [38.1, 67.2]],
    isActive: true
  };
  let receivedFilter;
  t.mock.method(Route, 'find', (filter) => {
    receivedFilter = filter;
    return {
      sort(sort) {
        assert.deepEqual(sort, { name: 1 });
        return { lean: async () => [pointRoute, regularRoute].filter((route) => route.isActive && route.kind !== filter.kind.$ne) };
      }
    };
  });

  const app = express();
  app.use('/api/routes', routeRoutes);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/routes`);
  assert.equal(response.status, 200);
  assert.deepEqual(receivedFilter, { isActive: true, kind: { $ne: 'point_to_point' } });
  assert.deepEqual(await response.json(), {
    success: true,
    routes: [{
      _id: 'regular-route-id',
      name: 'Legacy route',
      orderedStops: [
        { name: 'First stop', latitude: 38.0, longitude: 67.1, order: 1 },
        { name: 'Second stop', latitude: 38.1, longitude: 67.2, order: 2 }
      ],
      coordinates: [[38.0, 67.1], [38.1, 67.2]],
      isActive: true
    }]
  });
});
