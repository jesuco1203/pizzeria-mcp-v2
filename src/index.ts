import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required for MCP_sm');
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const restaurantLat = process.env.RESTAURANT_LATITUDE
  ? Number(process.env.RESTAURANT_LATITUDE)
  : null;
const restaurantLng = process.env.RESTAURANT_LONGITUDE
  ? Number(process.env.RESTAURANT_LONGITUDE)
  : null;
const apiKey = process.env.MCP_API_KEY || null;

const toRadians = (value: number) => (value * Math.PI) / 180;
const haversineKm = (lat1: number, lng1: number, lat2: number, lng2: number) => {
  const R = 6371;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

type StockStatus = {
  productId: string;
  isAvailable: boolean;
  shortages: Array<{ ingredientId: string; name: string; needed: number; available: number }>;
};

const checkRecipeStock = async (items: Array<{ id: string; quantity: number }>): Promise<StockStatus[]> => {
  if (!items.length) return [];
  const productIds = items.map((item) => item.id).filter(Boolean);
  if (!productIds.length) return [];

  const res = await pool.query(
    `
    SELECT pi.product_id,
           pi.ingredient_id,
           pi.quantity,
           i.name,
           i.current_stock
    FROM product_ingredients pi
    JOIN ingredients i ON i.id = pi.ingredient_id
    WHERE pi.product_id = ANY($1::text[])
    `,
    [productIds]
  );

  const itemsByProduct = new Map<string, { quantity: number }>();
  for (const item of items) {
    itemsByProduct.set(item.id, { quantity: item.quantity });
  }

  const byProduct = new Map<string, StockStatus>();
  for (const row of res.rows) {
    const productId = String(row.product_id);
    const orderQty = itemsByProduct.get(productId)?.quantity ?? 1;
    const needed = Number(row.quantity) * orderQty;
    const available = Number(row.current_stock);
    const shortage = available < needed;
    if (!byProduct.has(productId)) {
      byProduct.set(productId, { productId, isAvailable: true, shortages: [] });
    }
    if (shortage) {
      const entry = byProduct.get(productId)!;
      entry.isAvailable = false;
      entry.shortages.push({
        ingredientId: String(row.ingredient_id),
        name: String(row.name),
        needed,
        available
      });
    }
  }

  return productIds.map((productId) => byProduct.get(productId) || { productId, isAvailable: true, shortages: [] });
};

const assertDeliveryZonesTable = async () => {
  const res = await pool.query('SELECT to_regclass($1) as table_name', ['delivery_zones']);
  const exists = res.rows[0]?.table_name;
  if (!exists) {
    throw new Error('Tabla delivery_zones no existe');
  }
};

const getEtaMinutesForZone = async (zone: string) => {
  try {
    await assertDeliveryZonesTable();
  } catch {
    return null;
  }
  const res = await pool.query(
    `
    SELECT eta_minutes
    FROM delivery_zones
    WHERE is_active = true
      AND lower(name) = lower($1)
    LIMIT 1
    `,
    [zone]
  );
  if (res.rowCount === 0) return null;
  const eta = Number(res.rows[0]?.eta_minutes);
  return Number.isFinite(eta) ? eta : null;
};

const createServer = () => {
  const server = new Server(
    {
      name: 'pizzeria-sm-mcp',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'obtener_menu',
        description: 'Consulta las pizzas disponibles y sus precios actuales',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'crear_pedido',
        description: 'Registra un nuevo pedido en el sistema del dashboard',
        inputSchema: {
          type: 'object',
          properties: {
            phone_number: { type: 'string', description: 'Telefono del cliente' },
            items: {
              type: 'array',
              description: 'Detalle del pedido',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  price: { type: 'number' },
                  quantity: { type: 'number' }
                },
                required: ['id', 'name', 'price', 'quantity']
              }
            },
            total: { type: 'number' },
            delivery_cost: { type: 'number' },
            notes: { type: 'string' },
            latitude: { type: 'number' },
            longitude: { type: 'number' }
          },
          required: ['phone_number', 'items']
        }
      },
      {
        name: 'calcular_costo_envio',
        description: 'Calcula el costo de delivery segun la distancia al local',
        inputSchema: {
          type: 'object',
          properties: {
            latitude: { type: 'number' },
            longitude: { type: 'number' }
          },
          required: ['latitude', 'longitude']
        }
      },
      {
        name: 'consultar_estado',
        description: 'Consulta el estado de un pedido por order_id',
        inputSchema: {
          type: 'object',
          properties: {
            order_id: { type: 'string' },
            zone: { type: 'string', description: 'Distrito o zona (opcional)' }
          },
          required: ['order_id']
        }
      },
      {
        name: 'consultar_historial_cliente',
        description: 'Consulta los ultimos pedidos de un cliente por telefono',
        inputSchema: {
          type: 'object',
          properties: {
            phone_number: { type: 'string' }
          },
          required: ['phone_number']
        }
      },
      {
        name: 'actualizar_estado_pedido',
        description: 'Actualiza el estado de un pedido',
        inputSchema: {
          type: 'object',
          properties: {
            order_id: { type: 'string' },
            nuevo_estado: {
              type: 'string',
              enum: ['pending', 'cooking', 'on_the_way', 'delivered', 'cancelled']
            }
          },
          required: ['order_id', 'nuevo_estado']
        }
      },
      {
        name: 'verificar_disponibilidad_ingrediente',
        description: 'Verifica stock critico de un ingrediente por id',
        inputSchema: {
          type: 'object',
          properties: {
            ingredient_id: { type: 'string' }
          },
          required: ['ingredient_id']
        }
      },
      {
        name: 'verificar_stock_receta',
        description: 'Valida disponibilidad de ingredientes para productos solicitados',
        inputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  quantity: { type: 'number' }
                },
                required: ['id', 'quantity']
              }
            }
          },
          required: ['items']
        }
      },
      {
        name: 'obtener_costo_zona',
        description: 'Consulta el costo de delivery por zona o distrito',
        inputSchema: {
          type: 'object',
          properties: {
            zone: { type: 'string', description: 'Distrito o zona' },
            latitude: { type: 'number' },
            longitude: { type: 'number' }
          },
          required: ['zone']
        }
      },
      {
        name: 'repetir_ultimo_pedido',
        description: 'Obtiene el ultimo pedido de un cliente por telefono',
        inputSchema: {
          type: 'object',
          properties: {
            phone_number: { type: 'string' }
          },
          required: ['phone_number']
        }
      },
      {
        name: 'sugerir_complementos',
        description: 'Sugiere bebidas o extras disponibles',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number' }
          }
        }
      },
      {
        name: 'consultar_estado_por_telefono',
        description: 'Consulta el estado del pedido activo mas reciente por telefono',
        inputSchema: {
          type: 'object',
          properties: {
            phone_number: { type: 'string' },
            zone: { type: 'string', description: 'Distrito o zona (opcional)' }
          },
          required: ['phone_number']
        }
      }
    ]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (name === 'obtener_menu') {
      const res = await pool.query(
        `
        SELECT id, name, description, category, prices, image_url
        FROM products
        WHERE is_active = true
        ORDER BY category, name
        `
      );
      const menu = res.rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        category: row.category,
        prices: row.prices || {},
        image_url: row.image_url || null
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(menu) }]
      };
    }

    if (name === 'calcular_costo_envio') {
      if (restaurantLat === null || restaurantLng === null) {
        throw new Error('RESTAURANT_LATITUDE y RESTAURANT_LONGITUDE son requeridos');
      }
      const latitude = Number(args.latitude);
      const longitude = Number(args.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new Error('latitude y longitude son requeridos');
      }
      const distanceKm = haversineKm(restaurantLat, restaurantLng, latitude, longitude);
      const baseRadiusKm = 2;
      const baseCost = 3;
      const extraRate = 1.5;
      const extraKm = Math.max(0, distanceKm - baseRadiusKm);
      const extraCost = extraKm * extraRate;
      const totalCost = Number((baseCost + extraCost).toFixed(2));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              distance_km: Number(distanceKm.toFixed(2)),
              delivery_cost: totalCost
            })
          }
        ]
      };
    }

    if (name === 'consultar_estado') {
      const orderId = String(args.order_id || '').trim();
      const zone = typeof args.zone === 'string' ? args.zone.trim() : '';
      if (!orderId) {
        throw new Error('order_id es requerido');
      }
      const res = await pool.query(
        `
        SELECT status, created_at, cooking_at, dispatched_at, delivered_at, cancelled_at
        FROM orders
        WHERE id = $1
        `,
        [orderId]
      );
      if (res.rowCount === 0) {
        throw new Error('Pedido no encontrado');
      }
      const row = res.rows[0] as {
        status: string;
        created_at: Date;
        cooking_at?: Date;
        dispatched_at?: Date;
        delivered_at?: Date;
        cancelled_at?: Date;
      };
      const statusTimestamp =
        row.status === 'cooking'
          ? row.cooking_at ?? row.created_at
          : row.status === 'on_the_way'
          ? row.dispatched_at ?? row.created_at
          : row.status === 'delivered'
          ? row.delivered_at ?? row.created_at
          : row.status === 'cancelled'
          ? row.cancelled_at ?? row.created_at
          : row.created_at;
      const minutes = Math.max(0, Math.round((Date.now() - new Date(statusTimestamp).getTime()) / 60000));
      const etaMinutes = zone ? await getEtaMinutesForZone(zone) : null;
      const remaining =
        row.status === 'on_the_way' && etaMinutes !== null
          ? Math.max(0, etaMinutes - minutes)
          : null;
      const statusMap: Record<string, string> = {
        pending: `Tu pedido esta pendiente. Han pasado ${minutes} minutos desde que lo recibimos.`,
        cooking: `Tu pizza esta en el horno desde hace ${minutes} minutos.`,
        on_the_way: remaining !== null
          ? `Tu pedido va en camino. Salio hace ${minutes} minutos y faltan aprox ${remaining} minutos.`
          : `Tu pedido va en camino. Han pasado ${minutes} minutos desde la salida.`,
        delivered: 'Tu pedido ya fue entregado. Buen provecho.',
        cancelled: 'Tu pedido fue cancelado.'
      };
      const friendly = statusMap[row.status] || `Estado actual: ${row.status}.`;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: row.status,
              message: friendly,
              minutes_elapsed: minutes,
              eta_minutes: etaMinutes,
              remaining_minutes: remaining
            })
          }
        ]
      };
    }

    if (name === 'consultar_historial_cliente') {
      const phoneNumber = String(args.phone_number || '').trim();
      if (!phoneNumber) {
        throw new Error('phone_number es requerido');
      }
      const res = await pool.query(
        `
        SELECT id, items, total, status, created_at
        FROM orders
        WHERE phone_number = $1
        ORDER BY created_at DESC
        LIMIT 3
        `,
        [phoneNumber]
      );
      const history = res.rows.map((row) => ({
        order_id: row.id,
        items: row.items,
        total: Number(row.total),
        status: row.status,
        created_at: row.created_at
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(history) }]
      };
    }

    if (name === 'actualizar_estado_pedido') {
      const orderId = String(args.order_id || '').trim();
      const nuevoEstado = String(args.nuevo_estado || '').trim();
      const allowed = new Set(['pending', 'cooking', 'on_the_way', 'delivered', 'cancelled']);
      if (!orderId) {
        throw new Error('order_id es requerido');
      }
      if (!allowed.has(nuevoEstado)) {
        throw new Error('nuevo_estado invalido');
      }
      const timestampColumn =
        nuevoEstado === 'cooking'
          ? 'cooking_at'
          : nuevoEstado === 'on_the_way'
          ? 'dispatched_at'
          : nuevoEstado === 'delivered'
          ? 'delivered_at'
          : nuevoEstado === 'cancelled'
          ? 'cancelled_at'
          : null;
      const res = timestampColumn
        ? await pool.query(
            `
            UPDATE orders
            SET status = $1, ${timestampColumn} = NOW()
            WHERE id = $2
            RETURNING id, status
            `,
            [nuevoEstado, orderId]
          )
        : await pool.query(
            `
            UPDATE orders
            SET status = $1
            WHERE id = $2
            RETURNING id, status
            `,
            [nuevoEstado, orderId]
          );
      if (res.rowCount === 0) {
        throw new Error('Pedido no encontrado');
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ order_id: orderId, status: nuevoEstado }) }]
      };
    }

    if (name === 'verificar_disponibilidad_ingrediente') {
      const ingredientId = String(args.ingredient_id || '').trim();
      if (!ingredientId) {
        throw new Error('ingredient_id es requerido');
      }
      const res = await pool.query(
        `
        SELECT id, name, current_stock, min_stock_threshold
        FROM ingredients
        WHERE id = $1
        `,
        [ingredientId]
      );
      if (res.rowCount === 0) {
        throw new Error('Ingrediente no encontrado');
      }
      const row = res.rows[0] as {
        id: string;
        name: string;
        current_stock: number;
        min_stock_threshold: number;
      };
      const isLow = Number(row.current_stock) <= Number(row.min_stock_threshold);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ingredient_id: row.id,
              name: row.name,
              current_stock: Number(row.current_stock),
              min_stock_threshold: Number(row.min_stock_threshold),
              is_low: isLow
            })
          }
        ]
      };
    }

    if (name === 'verificar_stock_receta') {
      const items = Array.isArray(args.items) ? args.items : [];
      const normalized = items.map((item) => {
        const it = item as Record<string, unknown>;
        return {
          id: String(it.id ?? ''),
          quantity: Number(it.quantity ?? 1)
        };
      });
      if (!normalized.length || normalized.some((item) => !item.id)) {
        throw new Error('items debe incluir productos validos');
      }
      const stockStatus = await checkRecipeStock(normalized);
      return {
        content: [{ type: 'text', text: JSON.stringify(stockStatus) }]
      };
    }

    if (name === 'obtener_costo_zona') {
      const zone = String(args.zone || '').trim();
      const latitude = typeof args.latitude === 'number' ? args.latitude : null;
      const longitude = typeof args.longitude === 'number' ? args.longitude : null;
      if (!zone) {
        throw new Error('zone es requerido');
      }
      await assertDeliveryZonesTable();
      const res = await pool.query(
        `
        SELECT name, price, eta_minutes
        FROM delivery_zones
        WHERE is_active = true
          AND lower(name) = lower($1)
        LIMIT 1
        `,
        [zone]
      );
      if (res.rowCount === 0) {
        if (latitude !== null && longitude !== null) {
          if (restaurantLat === null || restaurantLng === null) {
            throw new Error('RESTAURANT_LATITUDE y RESTAURANT_LONGITUDE son requeridos');
          }
          const distanceKm = haversineKm(restaurantLat, restaurantLng, latitude, longitude);
          const baseRadiusKm = 2;
          const baseCost = 3;
          const extraRate = 1.5;
          const extraKm = Math.max(0, distanceKm - baseRadiusKm);
          const extraCost = extraKm * extraRate;
          const totalCost = Number((baseCost + extraCost).toFixed(2));
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  zone,
                  delivery_cost: totalCost,
                  eta_minutes: null,
                  method: 'haversine',
                  distance_km: Number(distanceKm.toFixed(2))
                })
              }
            ]
          };
        }
        throw new Error('Zona no encontrada');
      }
      const row = res.rows[0] as { name: string; price: number; eta_minutes?: number };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              zone: row.name,
              delivery_cost: Number(row.price),
              eta_minutes: row.eta_minutes ?? null,
              method: 'zone'
            })
          }
        ]
      };
    }

    if (name === 'repetir_ultimo_pedido') {
      const phoneNumber = String(args.phone_number || '').trim();
      if (!phoneNumber) {
        throw new Error('phone_number es requerido');
      }
      const res = await pool.query(
        `
        SELECT id, items, total, status, created_at
        FROM orders
        WHERE phone_number = $1
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [phoneNumber]
      );
      if (res.rowCount === 0) {
        throw new Error('No hay pedidos previos para este cliente');
      }
      const row = res.rows[0];
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              order_id: row.id,
              items: row.items,
              total: Number(row.total),
              status: row.status,
              created_at: row.created_at
            })
          }
        ]
      };
    }

    if (name === 'sugerir_complementos') {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(10, args.limit)) : 5;
      const res = await pool.query(
        `
        SELECT id, name, description, category, prices, image_url
        FROM products
        WHERE is_active = true
          AND category IN ('drink', 'extra')
        ORDER BY category, name
        LIMIT $1
        `,
        [limit]
      );
      const items = res.rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        category: row.category,
        prices: row.prices || {},
        image_url: row.image_url || null
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(items) }]
      };
    }

    if (name === 'consultar_estado_por_telefono') {
      const phoneNumber = String(args.phone_number || '').trim();
      const zone = typeof args.zone === 'string' ? args.zone.trim() : '';
      if (!phoneNumber) {
        throw new Error('phone_number es requerido');
      }
      const activeRes = await pool.query(
        `
        SELECT id, status, created_at, cooking_at, dispatched_at, delivered_at, cancelled_at
        FROM orders
        WHERE phone_number = $1
          AND status IN ('pending', 'cooking', 'on_the_way')
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [phoneNumber]
      );
      const res = (activeRes.rowCount ?? 0) > 0
        ? activeRes
        : await pool.query(
            `
            SELECT id, status, created_at, cooking_at, dispatched_at, delivered_at, cancelled_at
            FROM orders
            WHERE phone_number = $1
            ORDER BY created_at DESC
            LIMIT 1
            `,
            [phoneNumber]
          );
      if (res.rowCount === 0) {
        throw new Error('No hay pedidos registrados para este cliente');
      }
      const row = res.rows[0] as {
        id: string;
        status: string;
        created_at: Date;
        cooking_at?: Date;
        dispatched_at?: Date;
        delivered_at?: Date;
        cancelled_at?: Date;
      };
      const statusTimestamp =
        row.status === 'cooking'
          ? row.cooking_at ?? row.created_at
          : row.status === 'on_the_way'
          ? row.dispatched_at ?? row.created_at
          : row.status === 'delivered'
          ? row.delivered_at ?? row.created_at
          : row.status === 'cancelled'
          ? row.cancelled_at ?? row.created_at
          : row.created_at;
      const minutes = Math.max(0, Math.round((Date.now() - new Date(statusTimestamp).getTime()) / 60000));
      const etaMinutes = zone ? await getEtaMinutesForZone(zone) : null;
      const remaining =
        row.status === 'on_the_way' && etaMinutes !== null
          ? Math.max(0, etaMinutes - minutes)
          : null;
      const statusMap: Record<string, string> = {
        pending: `Tu pedido esta pendiente. Han pasado ${minutes} minutos desde que lo recibimos.`,
        cooking: `Tu pizza esta en el horno desde hace ${minutes} minutos.`,
        on_the_way: remaining !== null
          ? `Tu pedido va en camino. Salio hace ${minutes} minutos y faltan aprox ${remaining} minutos.`
          : `Tu pedido va en camino. Han pasado ${minutes} minutos desde la salida.`,
        delivered: 'Tu pedido ya fue entregado. Buen provecho.',
        cancelled: 'Tu pedido fue cancelado.'
      };
      const friendly = statusMap[row.status] || `Estado actual: ${row.status}.`;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              order_id: row.id,
              status: row.status,
              message: friendly,
              minutes_elapsed: minutes,
              eta_minutes: etaMinutes,
              remaining_minutes: remaining
            })
          }
        ]
      };
    }

    if (name === 'crear_pedido') {
      const phoneNumber = String(args.phone_number || '').trim();
      const items = Array.isArray(args.items) ? args.items : [];
      const notes = typeof args.notes === 'string' ? args.notes : null;
      const providedTotal = typeof args.total === 'number' ? args.total : null;
      const deliveryCost = typeof args.delivery_cost === 'number' ? args.delivery_cost : null;
      const latitude = typeof args.latitude === 'number' ? args.latitude : null;
      const longitude = typeof args.longitude === 'number' ? args.longitude : null;

      if (!phoneNumber) {
        throw new Error('phone_number es requerido');
      }
      if (!items.length) {
        throw new Error('items debe contener al menos un producto');
      }

      const normalizedItems = items.map((item) => {
        const it = item as Record<string, unknown>;
        return {
          id: String(it.id ?? ''),
          name: String(it.name ?? ''),
          price: Number(it.price ?? 0),
          quantity: Number(it.quantity ?? 1)
        };
      });

      const productIds = normalizedItems.map((item) => item.id).filter(Boolean);
      if (!productIds.length) {
        throw new Error('items debe contener productos con id valido');
      }

      const productCheck = await pool.query(
        'SELECT id FROM products WHERE is_active = true AND id = ANY($1::text[])',
        [productIds]
      );
      const activeIds = new Set(productCheck.rows.map((row) => row.id as string));
      const inactiveIds = productIds.filter((id) => !activeIds.has(id));
      if (inactiveIds.length > 0) {
        throw new Error(`Productos inactivos o inexistentes: ${inactiveIds.join(', ')}`);
      }

      const stockStatus = await checkRecipeStock(
        normalizedItems.map((item) => ({ id: item.id, quantity: item.quantity }))
      );
      const outOfStock = stockStatus.filter((entry) => !entry.isAvailable);
      if (outOfStock.length > 0) {
        const detail = outOfStock
          .map((entry) => `${entry.productId} (${entry.shortages.map((s) => s.name).join(', ')})`)
          .join('; ');
        throw new Error(`Stock insuficiente para: ${detail}`);
      }

      const computedTotal = normalizedItems.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0
      );
      const total = providedTotal ?? computedTotal + (deliveryCost ?? 0);

      const locationNote =
        latitude !== null && longitude !== null
          ? `GPS:${latitude},${longitude}`
          : null;
      const deliveryNote =
        deliveryCost !== null ? `Delivery:S/${deliveryCost.toFixed(2)}` : null;
      const mergedNotes = ['[MCP Order]', notes, locationNote, deliveryNote]
        .filter(Boolean)
        .join(' ')
        .trim() || null;

      const insert = await pool.query(
        `
        INSERT INTO orders (phone_number, source, items, total, status, notes)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id
        `,
        [phoneNumber, 'web', JSON.stringify(normalizedItems), total, 'pending', mergedNotes]
      );

      const orderId = insert.rows[0]?.id as string;
      return {
        content: [{ type: 'text', text: JSON.stringify({ order_id: orderId }) }]
      };
    }

    throw new Error('Herramienta no encontrada');
  });

  return server;
};

const app = createMcpExpressApp({ host: '0.0.0.0' });
const transports: Record<string, SSEServerTransport> = {};

app.use((req, res, next) => {
  if (!apiKey) {
    return next();
  }
  const provided = req.header('x-api-key');
  if (provided !== apiKey) {
    res.status(401).send('Unauthorized');
    return;
  }
  next();
});

app.get('/mcp', async (req, res) => {
  try {
    const transport = new SSEServerTransport('/messages', res);
    const sessionId = transport.sessionId;
    transports[sessionId] = transport;
    transport.onclose = () => {
      delete transports[sessionId];
    };
    const server = createServer();
    await server.connect(transport);
  } catch (error) {
    console.error('Error establishing SSE stream:', error);
    if (!res.headersSent) {
      res.status(500).send('Error establishing SSE stream');
    }
  }
});

app.post('/messages', async (req, res) => {
  const sessionId = req.query.sessionId;
  if (!sessionId || typeof sessionId !== 'string') {
    res.status(400).send('Missing sessionId parameter');
    return;
  }
  const transport = transports[sessionId];
  if (!transport) {
    res.status(404).send('Session not found');
    return;
  }
  try {
    await transport.handlePostMessage(req, res, req.body);
  } catch (error) {
    console.error('Error handling request:', error);
    if (!res.headersSent) {
      res.status(500).send('Error handling request');
    }
  }
});

const port = Number(process.env.PORT || 3002);
app.listen(port, (error?: unknown) => {
  if (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
  console.log(`MCP SSE server listening on port ${port}`);
});

process.on('SIGINT', async () => {
  for (const sessionId of Object.keys(transports)) {
    try {
      await transports[sessionId].close();
    } catch (error) {
      console.error(`Error closing transport ${sessionId}:`, error);
    } finally {
      delete transports[sessionId];
    }
  }
  await pool.end();
  process.exit(0);
});
