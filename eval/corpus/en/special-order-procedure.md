# Customer Special Orders for Imported Titles: Step-by-Step Procedure

Maintained by the Imported Titles Desk. Last revised 10 February 2026.

Use this procedure when a customer asks for a foreign-language title that is not in stock at any Inkbrook store. Domestic titles follow the ordinary store ordering process and take no deposit.

## Before you start

- The customer must be a member of any tier, or leave a mobile number so we can send the arrival notice.
- You need the 13-digit ISBN. A title and author alone are not enough to request a quote.
- A quote is valid for 7 days. After that the price must be requested again.

## Steps

1. Check stock. Search the ISBN in the Spine inventory system. If another store in the same city has it on the shelf, offer a transfer instead of a special order.
2. Request a quote. Fill in form SO-1 with the ISBN, quantity and the customer's member number. The Desk replies with a quote number and a price within 2 business days.
3. Take the deposit. Collect 30% of the quoted price, with a minimum of CNY 50 per order. Collector-tier members may have the deposit waived by a buyer.
4. Create the order. In the POS, choose order type `SPO`, enter the quote number and take the deposit against it. Hand the customer the printed order slip.
5. Wait for the cut-off. The Desk consolidates all special orders every Thursday at 16:00 and sends them to the distributor. An order created after the cut-off goes out the following week.
6. Track the shipment. Typical lead time is 21 to 35 calendar days from the cut-off. The order status in the POS changes from `PLACED` to `SHIPPED` to `ARRIVED`.
7. Receive the book. Scan it in under the special-order location, not the open shelf. The system sends the customer a text message within 24 hours of the scan.
8. Hand over. The customer pays the balance and collects the book within 14 days of the arrival notice.

## Key parameters

| Parameter | Value |
|---|---|
| Deposit | 30% of the quoted price, minimum CNY 50 |
| Quote validity | 7 days |
| Weekly cut-off | Thursday 16:00 |
| Lead time | 21 to 35 calendar days |
| Collection window | 14 days after the arrival notice |
| Reminder messages | Day 5 and day 12 |
| Forfeit | On day 30 the deposit is forfeited and the book goes to the open shelf |
| Maximum quantity | 5 copies per order; more needs Desk approval |

## Cancelling

- Before the weekly cut-off: the customer may cancel and the deposit is refunded in full.
- After the cut-off: the deposit is not refundable unless the distributor confirms the cancellation in writing.
- After arrival: no cancellation. A book damaged in transit is the exception; the customer chooses between a full refund and a reorder.

## Troubleshooting

| Message or symptom | Cause | What to do |
|---|---|---|
| `E-409 duplicate order` | An open special order already exists for the same member and ISBN | Find the earlier order and change its quantity instead of creating a new one |
| `E-417 quote expired` | More than 7 days have passed since the quote | Submit form SO-1 again to get a new quote number |
| `E-422 ISBN not found` | A 10-digit ISBN was entered, or the title is print-on-demand | Convert to the 13-digit ISBN and retry; print-on-demand titles cannot be ordered |
| Order type `SPO` is missing in the POS | The cashier account lacks the `special_order.create` permission | Ask the store manager to create the order or to request the permission |
| Status stuck at `PLACED` for more than 10 days | The distributor has not confirmed the line | Email the Desk with the quote number; do not create a second order |
