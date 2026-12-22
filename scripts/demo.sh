#!/usr/bin/env bash
# One order from checkout to delivery, using only curl, jq and openssl.
#   ./scripts/demo.sh https://your-deployment
set -euo pipefail
URL="${1:-http://localhost:3000}"
SECRET="${PAYMENT_WEBHOOK_SECRET:-whsec_aiopen_r2_test}"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
post() { curl -sS -X POST "$URL$1" -H "authorization: Bearer $2" -H 'content-type: application/json' "${@:4}" -d "$3"; }

# A random spot, so riders of an earlier run are not nearby.
LAT=$((10 + RANDOM % 15)).$((RANDOM % 9)); LNG=$((74 + RANDOM % 8)).$((RANDOM % 9))

say '1. Create a rider, a restaurant and a customer'
ACTORS=$(curl -sS -X POST "$URL/api/eval/actors" -H 'content-type: application/json' \
  -d "{\"riders\":2,\"restaurants\":1,\"customers\":1,\"near\":{\"lat\":$LAT,\"lng\":$LNG},\"rider_capacity\":2}")
get() { jq -r "$1" <<<"$ACTORS"; }
RIDER=$(get .riders[0].id); RIDER_T=$(get .riders[0].token)
SHOP=$(get .restaurants[0].id); SHOP_T=$(get .restaurants[0].token); CUST_T=$(get .customers[0].token)

post "/api/riders/$RIDER/location" "$RIDER_T" "{\"lat\":${LAT}001,\"lng\":${LNG}001}" >/dev/null

say '2. Place an order'
ORDER=$(post /api/orders "$CUST_T" "{\"restaurant_id\":\"$SHOP\",\"items\":[{\"name\":\"Masala dosa\",\"quantity\":2,\"price\":120}],\"delivery\":{\"lat\":${LAT}1,\"lng\":${LNG}1}}" -H "idempotency-key: demo-$RANDOM$RANDOM")
ID=$(jq -r .id <<<"$ORDER"); TOTAL=$(jq -r .total <<<"$ORDER")
jq -c '{id,status,total,payment_status,eta}' <<<"$ORDER"

say '3. The restaurant cannot accept before payment'
post "/api/orders/$ID/status" "$SHOP_T" '{"status":"ACCEPTED"}' | jq -c .error

say '4. Signed payment webhook, then the same event again'
BODY="{\"id\":\"evt_$ID\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ID\",\"amount\":$TOTAL}}"
T=$(date +%s); SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
for _ in 1 2; do curl -sS -X POST "$URL/api/payments/webhook" -H 'content-type: application/json' -H "x-signature: t=$T,v1=$SIG" -d "$BODY"; echo; done

say '5. Open the live tracking stream, accept and prepare the food'
curl -sSN "$URL/api/orders/$ID/track" -H "authorization: Bearer $CUST_T" | sed -un 's/^data: \(.\{0,220\}\).*/   [live] \1/p' & STREAM=$!
trap 'kill $STREAM 2>/dev/null || true' EXIT
for s in ACCEPTED READY; do post "/api/orders/$ID/status" "$SHOP_T" "{\"status\":\"$s\"}" | jq -c '{status}'; done

say '6. The rider gets an offer and accepts it'
for _ in $(seq 40); do
  OFFER=$(curl -sS "$URL/api/riders/$RIDER/offers" -H "authorization: Bearer $RIDER_T" | jq -r '.offers[0].offer_id // empty')
  [ -n "$OFFER" ] && break; sleep 0.25
done
post "/api/riders/$RIDER/offers/$OFFER/accept" "$RIDER_T" '{}' | jq -c .

say '7. Pick up, ride and deliver'
post "/api/orders/$ID/status" "$RIDER_T" '{"status":"PICKED_UP"}' | jq -c '{status}'
for step in 02 05 08; do post "/api/riders/$RIDER/location" "$RIDER_T" "{\"lat\":$LAT$step,\"lng\":$LNG$step}" >/dev/null; sleep 0.4; done

say '8. Ask support'
post /api/support/ask "$CUST_T" "{\"question\":\"Where is my order and why is it late?\",\"order_id\":\"$ID\"}" | jq '{answer,status,source}'
post "/api/orders/$ID/status" "$RIDER_T" '{"status":"DELIVERED"}' | jq -c '{status}'
sleep 0.5

say '9. Why did this rider get the order?'
curl -sS "$URL/api/orders/$ID/dispatch" -H "authorization: Bearer $SHOP_T" | jq -c '.decisions[] | {outcome,rider_id,radius_m,surge,candidates}'
