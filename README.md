MCP_sm

Servicio MCP para la pizzeria.

3. Conectando con tu base de datos actual
Como tu base de datos ya esta en Dokploy alimentando al Bot de WhatsApp y al Dashboard:

Solo necesitas obtener la Internal URL de esa base de datos desde el panel de Dokploy
(ej. postgresql://user:pass@localhost:5432/db_pizzeria).

Esa URL la pondras en el archivo .env de tu nuevo servicio MCP.

Variables de entorno
- DATABASE_URL
- PORT
- RESTAURANT_LATITUDE
- RESTAURANT_LONGITUDE
- MCP_API_KEY (si se define, se exige header X-API-KEY)

Transporte SSE
- GET /mcp para abrir el stream SSE.
- POST /messages?sessionId=... para enviar mensajes JSON-RPC.

Ejecutar en local:
1) Copia MCP_sm/.env.example a MCP_sm/.env y completa DATABASE_URL, RESTAURANT_LATITUDE, RESTAURANT_LONGITUDE.
2) npm run build
3) npm start

Docker
- Build: docker build -t pizzeria-mcp .
- Run: docker run --env-file .env -p 3002:3002 pizzeria-mcp

Schema minimo requerido
```sql
CREATE TABLE IF NOT EXISTS delivery_zones (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) UNIQUE NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  eta_minutes INTEGER DEFAULT 30,
  is_active BOOLEAN DEFAULT true
);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cooking_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
```

Notas
- Si no existe la zona en delivery_zones, obtener_costo_zona puede usar fallback GPS si envias latitude/longitude.
