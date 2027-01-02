-- all dates are fixed, so that the numbers stay the same

INSERT INTO shop_dev.categories VALUES
    (1, 'Kitchen'), (2, 'Garden'), (3, 'Toys'), (4, 'Books'), (5, 'Sports'), (6, 'Lighting');

-- the products 57 to 60 have a category that is not in categories
INSERT INTO shop_dev.products
SELECT
    number + 1 AS product_id,
    concat(
        ['Small', 'Large', 'Classic', 'Modern', 'Folding'][number % 5 + 1],
        ' ',
        ['Lamp', 'Chair', 'Kettle', 'Ball', 'Puzzle', 'Basket', 'Notebook', 'Blanket', 'Shelf', 'Mug', 'Clock', 'Tent'][intDiv(number, 5) + 1]
    ) AS name,
    if(number < 56, number % 6 + 1, 9) AS category_id,
    5 + sipHash64(number, 'price') % 9000 / 100 AS price,
    number % 11 != 0 AS is_active
FROM numbers(60);

-- there is no rate for SEK
INSERT INTO shop_dev.exchange_rates VALUES
    ('EUR', 1, '2026-10-01 00:00:00'), ('USD', 0.91, '2026-10-01 00:00:00'), ('GBP', 1.17, '2026-10-01 00:00:00'), ('CHF', 1.06, '2026-10-01 00:00:00');

-- they were loaded while their tables were empty
SYSTEM RELOAD DICTIONARY shop_dev.products_dict;

SYSTEM RELOAD DICTIONARY shop_dev.exchange_rates_dict;

INSERT INTO shop_dev.customers
SELECT
    number + 1 AS customer_id,
    concat(
        ['Anna', 'Ben', 'Carla', 'David', 'Emma', 'Felix', 'Grace', 'Hugo'][sipHash64(number, 'first') % 8 + 1],
        ' ',
        ['Smith', 'Garcia', 'Muller', 'Rossi', 'Tanaka', 'Silva', 'Novak'][sipHash64(number, 'last') % 7 + 1]
    ) AS name,
    concat('customer', toString(customer_id), '@example.com') AS email,
    ['DE', 'DE', 'US', 'GB', 'CH', 'SE', 'FR'][sipHash64(number, 'country') % 7 + 1] AS country_code,
    toDateTime('2026-01-01 00:00:00') + sipHash64(number, 'registered') % (86400 * 270) AS registered_at
FROM numbers(200);

INSERT INTO shop_dev.campaigns VALUES
    (1, 'Autumn sale', 4000), (2, 'Black Friday', 9000), (3, 'Christmas', 7500), (4, 'Newsletter', 500);

-- the clicks of campaign 7 have no row in campaigns
INSERT INTO shop_dev.ad_clicks
SELECT
    number + 1 AS click_id,
    [1, 2, 2, 3, 3, 4, 7][sipHash64(number, 'campaign') % 7 + 1] AS campaign_id,
    0.05 + number % 40 / 100 AS cost_eur,
    toDateTime('2026-10-01 00:00:00') + sipHash64(number, 'clicked') % (86400 * 90) AS clicked_at
FROM numbers(800);

INSERT INTO shop_dev.orders (order_id, customer_id, created_at, status, currency, items, gift_message)
SELECT
    number + 1 AS order_id,
    sipHash64(number, 'customer') % 200 + 1 AS customer_id,
    toDateTime('2026-10-01 00:00:00') + sipHash64(number, 'created') % (86400 * 90) AS created_at,
    multiIf(number % 20 = 0, 'cancelled', number % 25 = 1, 'new', number % 3 = 0, 'paid', 'shipped') AS status,
    ['EUR', 'EUR', 'EUR', 'USD', 'GBP', 'CHF', 'SEK'][sipHash64(number, 'currency') % 7 + 1] AS currency,
    arrayMap(
        position -> (sipHash64(number, position, 'product') % 60 + 1, sipHash64(number, position, 'quantity') % 3 + 1, 5 + sipHash64(number, position, 'price') % 9000 / 100),
        range(1 + number % 3)
    ) AS items,
    '' AS gift_message
FROM numbers(1500);

INSERT INTO shop_dev.card_payments
SELECT
    number + 1 AS payment_id,
    number + 1 AS order_id,
    10 + sipHash64(number, 'amount') % 20000 / 100 AS amount_eur,
    if(number % 30 = 7, 'declined', 'approved') AS status,
    toDateTime('2026-10-01 00:00:00') + sipHash64(number, 'created') % (86400 * 90) + 600 AS paid_at
FROM numbers(900)
WHERE number % 20 != 0 AND number % 25 != 1;

INSERT INTO shop_dev.wallet_payments
SELECT
    number + 1 AS payment_id,
    number + 1 AS order_id,
    10 + sipHash64(number, 'amount') % 20000 / 100 AS amount_eur,
    ['PayPal', 'Apple Pay', 'Google Pay'][number % 3 + 1] AS provider,
    toDateTime('2026-10-01 00:00:00') + sipHash64(number, 'created') % (86400 * 90) + 300 AS paid_at
FROM numbers(900, 600)
WHERE number % 20 != 0 AND number % 25 != 1;

INSERT INTO shop_dev.refunds
SELECT
    number + 1 AS refund_id,
    number * 37 + 3 AS payment_id,
    5 + sipHash64(number, 'refund') % 5000 / 100 AS amount_eur,
    toDateTime('2026-10-08 00:00:00') + sipHash64(number, 'refunded') % (86400 * 80) AS refunded_at
FROM numbers(25);

INSERT INTO shop_dev.shipments (shipment_id, order_id, carrier, promised_on, delivered_on, tracking_code)
SELECT
    number + 1 AS shipment_id,
    number + 1 AS order_id,
    ['DHL', 'UPS', 'DPD'][sipHash64(number, 'carrier') % 3 + 1] AS carrier,
    toDate(toDateTime('2026-10-01 00:00:00') + sipHash64(number, 'created') % (86400 * 90)) + 4 AS promised_on,
    if(number % 200 = 11, NULL, promised_on - 1 + sipHash64(number, 'days') % 4) AS delivered_on,
    concat('T', toString(number + 1)) AS tracking_code
FROM numbers(1500)
WHERE number % 20 != 0 AND number % 25 != 1 AND number % 3 != 0;

-- product 23 was sold more often than it was delivered to the warehouse Berlin
INSERT INTO shop_dev.stock_movements
SELECT
    number + 1 AS movement_id,
    number % 60 + 1 AS product_id,
    ['Berlin', 'Lyon'][intDiv(number, 60) % 2 + 1] AS warehouse,
    multiIf(product_id = 23 AND warehouse = 'Berlin', -4, number < 120, 40 + number % 50, -(sipHash64(number, 'sold') % 9 + 1)) AS change,
    toDateTime('2026-10-01 00:00:00') + number * 600 AS moved_at
FROM numbers(300);

INSERT INTO shop_dev.support_tickets
SELECT
    number + 1 AS ticket_id,
    sipHash64(number, 'customer') % 200 + 1 AS customer_id,
    ['delivery', 'delivery', 'payment', 'return'][sipHash64(number, 'topic') % 4 + 1] AS topic,
    if(number % 13 = 0, 'open', 'closed') AS status,
    toDateTime('2026-10-01 00:00:00') + number * 7000 AS opened_at
FROM numbers(50);

INSERT INTO shop_dev.audit_log_2025
SELECT
    toDateTime('2025-06-01 00:00:00') + number * 9000 AS event_time,
    ['maria', 'oleg', 'yuki'][number % 3 + 1] AS employee,
    ['login', 'price change', 'refund'][sipHash64(number, 'action') % 3 + 1] AS action
FROM numbers(800);

INSERT INTO shop_dev.audit_log_2026
SELECT
    toDateTime('2026-01-01 00:00:00') + number * 20000 AS event_time,
    ['maria', 'oleg', 'yuki'][number % 3 + 1] AS employee,
    ['login', 'price change', 'refund'][sipHash64(number, 'action 2026') % 3 + 1] AS action
FROM numbers(1500);

INSERT INTO shop_dev.web_events_local
SELECT
    number + 1 AS event_id,
    toDateTime('2026-10-01 00:00:00') + sipHash64(intDiv(number, 8), 'started') % (86400 * 90) + number % 8 * 40 AS event_time,
    intDiv(number, 8) + 1 AS session_id,
    if(session_id % 4 = 0, 0, sipHash64(session_id, 'customer') % 200 + 1) AS customer_id,
    multiIf(number % 8 = 7 AND session_id % 9 = 0, 'purchase', number % 8 IN (2, 4, 5), 'product_view', number % 8 = 6, 'add_to_cart', 'page_view') AS event_type,
    if(event_type = 'page_view', 0, least(sipHash64(number, 'product') % 60, sipHash64(number, 'popular') % 60) + 1) AS product_id,
    multiIf(event_type = 'product_view', concat('/product/', toString(product_id)), event_type = 'page_view', ['/', '/sale', '/help'][sipHash64(number, 'page') % 3 + 1], '/cart') AS url,
    ['mobile', 'mobile', 'desktop', 'tablet'][sipHash64(session_id, 'device') % 4 + 1] AS device
FROM numbers(8000);

SYSTEM REFRESH VIEW shop_dev.mv_customer_segments;

SYSTEM REFRESH VIEW shop_dev.mv_net_revenue_daily;

SYSTEM WAIT VIEW shop_dev.mv_net_revenue_daily;

SYSTEM REFRESH VIEW shop_dev.mv_kpi_daily;

SYSTEM WAIT VIEW shop_dev.mv_kpi_daily;
