import { z } from 'zod';

export const locationSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0),
  timestamp: z.number().finite().optional()
});

export const startRouteSchema = z.object({
  routeId: z.string().min(1),
  fromStopIndex: z.number().int().min(0),
  toStopIndex: z.number().int().min(0),
  pickupAlongRoute: z.boolean().optional().default(true),
  seats: z.number().int().min(1).max(12).optional()
});

export const orderSchema = z.object({
  routeId: z.string().min(1),
  fromStop: z.number().int().min(0),
  toStop: z.number().int().min(0),
  seats: z.number().int().min(1).max(12).default(1),
  driverId: z.string().min(1).optional()
});
