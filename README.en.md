# maquininha

**Test Pix payments, recurring Pix (Pix Automático), Checkout Pro and webhooks from Mercado Pago and Asaas on your own machine. No account, no keys, no real money.**

[Em português](README.md)

![The maquininha panel: an approved R$ 49.90 Pix, with the notices it sent printed on the paper roll](assets/painel.webp)

"Maquininha" is what Brazilians call the card machine on every shop counter. This one runs locally:

```bash
npx maquininha
```

The panel opens in your browser (in Portuguese). Type an amount, press green to create the Pix and green again to have the customer pay it. Your app receives a webhook signed like the real one.

## Break it on purpose

Turn the dial before approving, and the webhook arrives normally, twice at once (`Repetido`), late (`Atrasado`), never (`Perdido`), forged (`Falso`) or out of order (`Fora de ordem`). Failed deliveries are retried on the provider's schedule, 60 times faster.

Haven't written your webhook yet? [pagou](https://github.com/marden-melo/pagou) receives the notices from Mercado Pago and Asaas and takes care of the repeated, forged and out of order ones.

## Connect your app

With the official Mercado Pago library (v2 and v3), axios, or any Node code that uses `fetch` or `node:https`:

```bash
npm install -D maquininha
```

```bash
node --import maquininha/register app.js
```

The `undici` package used directly (`request`, `fetch`, `stream`, `Agent`, `Pool`, `Client`), `node:http2` and other connections of your own are not diverted: they fail before leaving for Mercado Pago or Asaas. A connection straight to an IP address, or made by a program in another language that your app starts, is not covered.

In other languages, point the API address to `http://localhost:4040/v1` (Mercado Pago), `http://localhost:4040/checkout/preferences` (Checkout Pro) or `http://localhost:4040/v3` (Asaas). Any access token works.

## Checkout Pro

Create the preference as usual. Its `init_point` opens a test payment page on your machine, where you pay with Pix, an approved card, a refused card or a boleto. The webhook goes to your `notification_url` and the customer returns to the right `back_urls`, with the same parameters as the real service.

## Recurring Pix with Asaas (Pix Automático)

The customer authorizes once, by paying the first QR Code, and their bank pays the next charges. In the panel, pick Asaas, type an amount, choose `Todo mês` (every month) and create the Pix. The keys then approve or refuse the authorization, move to the next month (`Próximo mês`), approve or refuse that charge and try it again (`Tentar de novo`). Your app receives the events Asaas documents, and the dial breaks them too.

The API covers `/v3/pix/automatic/authorizations`, `/v3/pix/automatic/paymentInstructions` with its `/retries`, and `POST /v3/payments` with `pixAutomaticAuthorizationId`. Only the `MANUAL` mode is here, in which your app creates the charge of each cycle; `SUBSCRIPTION` answers 501.

Two mistakes worth testing: activating the plan on `PAYMENT_RECEIVED`, before `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_ACTIVATED`, and waiting for `PAYMENT_RECEIVED` in the following months, when the event is `PAYMENT_CONFIRMED`.

## Check your webhook

```bash
npx maquininha prova --webhook http://localhost:3000/webhook
```

It exits with an error when a delivery fails, so it also works in CI. Answering 200 to a forged notice is only a warning, because your app may have ignored it. Add `--estrito` (strict) to make that an error too: only a 4xx answer, such as 401, passes.

## In your tests

```js
import { start } from 'maquininha'

const maquininha = await start({ port: 0, webhook: 'http://localhost:3000/webhook' })
const [charge] = maquininha.simulator.charges.values()
await maquininha.simulator.act(charge.key, 'pay', 'duplicate')
await maquininha.close()
```

Actions: `pay`, `refuse`, `refund`, `expire`, `cancel`. Scenarios: `normal`, `duplicate`, `late`, `lost`, `forged`, `disorder`.

For recurring Pix, use `simulator.authorizations` and `simulator.advance(key, step, scenario)`. Steps: `approve`, `refuse` and `expire` for the authorization, then `next`, `pay`, `fail`, `retry` and `cancel`.

## Limits

It follows the public documentation and makes a few assumptions where the docs are silent; the [Portuguese README](README.md#onde-ela-pode-ser-diferente-do-serviço-real) lists them. Unsupported routes answer 501. Run a final test in the provider's own sandbox before going live.

If it saved you some time, you can [support it on GitHub Sponsors](https://github.com/sponsors/marden-melo), from any country.

Needs Node 22.18 or newer. MIT licensed. Independent project, not affiliated with Mercado Pago or Asaas.
