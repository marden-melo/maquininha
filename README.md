# maquininha

**Teste Pix, Pix Automático, Checkout Pro e webhooks do Mercado Pago e do Asaas no seu computador, sem conta, sem chave e sem pagar nada.**

[In English](https://github.com/marden-melo/maquininha/blob/main/README.en.md)

![Painel da maquininha: um Pix de R$ 49,90 aprovado, com os avisos enviados impressos na bobina](https://raw.githubusercontent.com/marden-melo/maquininha/main/assets/painel.webp)

```bash
npx maquininha
```

O painel abre no navegador. Digite um valor, aperte o verde para gerar o Pix e o verde de novo para o cliente "pagar". O aviso chega ao seu sistema assinado como o de verdade.

## O que dá errado na vida real, e você testa aqui

Gire o botão do painel antes de aprovar:

| Como o aviso chega | O que acontece                               | O que o seu sistema deve fazer         |
| ------------------ | -------------------------------------------- | -------------------------------------- |
| Normal             | Um aviso, assinado, logo depois do pagamento | Liberar o pedido                       |
| Repetido           | O mesmo aviso, duas vezes ao mesmo tempo     | Liberar uma vez só                     |
| Atrasado           | O cliente já pagou, o aviso demora           | Não cancelar o pedido antes da hora    |
| Perdido            | O aviso nunca chega                          | Consultar a cobrança por conta própria |
| Falso              | Assinatura errada, e o pagamento não existe  | Recusar                                |
| Fora de ordem      | O aviso de pago chega antes do de criado     | Manter o pedido pago                   |

Se o seu sistema falhar, a maquininha tenta de novo como o serviço faria, só que 60 vezes mais rápido.

Ainda não escreveu essa parte? A [pagou](https://github.com/marden-melo/pagou) recebe os avisos do Mercado Pago e do Asaas e já cuida dos repetidos, falsos e fora de ordem.

## Ligar no seu sistema

### Node, com a biblioteca oficial do Mercado Pago

```bash
npm install -D maquininha
```

```bash
node --import maquininha/register app.js
```

Seu código não muda. As chamadas para `api.mercadopago.com` e `api.asaas.com` passam a ir para a maquininha, feitas com `fetch`, com o axios ou com as versões 2 e 3 da biblioteca oficial. Com Next.js e outras ferramentas, use a variável `NODE_OPTIONS`:

```bash
NODE_OPTIONS="--import maquininha/register" npm run dev
```

No PowerShell do Windows:

```powershell
$env:NODE_OPTIONS="--import maquininha/register"; npm run dev
```

O pacote `undici` usado direto (`request`, `fetch`, `stream`, `Agent`, `Pool`, `Client`), o `node:http2` e outras conexões próprias não são desviados: recebem um erro antes de sair para o Mercado Pago ou o Asaas. Ficam de fora uma conexão feita direto para um endereço IP e as de programas em outra linguagem que o seu sistema abra.

Os processos do Node.js que o seu sistema abre também são desviados, a não ser que você troque a variável `NODE_OPTIONS` deles.

O registro se recusa a rodar com `NODE_ENV=production`, também nesses processos.

### Qualquer outra linguagem

Troque o endereço da API no ambiente de desenvolvimento:

| Serviço      | Endereço                                     |
| ------------ | -------------------------------------------- |
| Mercado Pago | `http://localhost:4040/v1`                   |
| Checkout Pro | `http://localhost:4040/checkout/preferences` |
| Asaas        | `http://localhost:4040/v3`                   |

Qualquer chave de acesso serve. O segredo que assina os avisos aparece no terminal e no painel.

## Checkout Pro

Crie a preferência como sempre. O `init_point` abre uma página de pagamento de teste no seu computador: escolha Pix, cartão que aprova, cartão que recusa ou boleto. O aviso sai para a `notification_url`, e o cliente volta para a `back_urls` certa, com os mesmos parâmetros do serviço real.

No painel você vê a mesma venda e pode atrasar, repetir ou falsificar o aviso do Pix.

## Pix Automático do Asaas

O cliente autoriza uma vez, pagando o primeiro QR Code, e o banco dele paga as próximas cobranças. Aqui você vive meses de uma assinatura em um minuto, com os mesmos eventos que o Asaas documenta.

No painel, escolha Asaas, digite o valor, toque em "Todo mês" e gere o Pix. Depois:

| Tecla          | O que acontece                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------- |
| Aprovar        | O cliente paga e o banco confirma: a assinatura fica ativa. Nos outros meses, o débito é pago       |
| Recusar        | Na autorização, o Pix cai mas o banco não confirma. Nos outros meses, falta saldo                   |
| Vencer         | Ninguém paga o primeiro QR Code                                                                     |
| Próximo mês    | Cria a cobrança seguinte e o banco agenda o débito                                                  |
| Tentar de novo | Marca outra tentativa da cobrança recusada, quando a autorização permite: até 3, em 7 dias corridos |

O link "Cliente cancela no banco" encerra a assinatura e o que estava agendado. O botão giratório vale para tudo isso: dá para repetir, atrasar, perder, falsificar ou embaralhar os avisos de cada passo.

Pelo seu sistema, as chamadas são as mesmas do Asaas:

```
POST, GET    /v3/pix/automatic/authorizations
GET, DELETE  /v3/pix/automatic/authorizations/{id}
GET          /v3/pix/automatic/paymentInstructions
GET          /v3/pix/automatic/paymentInstructions/{id}
POST         /v3/pix/automatic/paymentInstructions/{id}/retries
POST         /v3/payments, com pixAutomaticAuthorizationId
```

Só o modo `MANUAL` existe aqui, em que o seu sistema cria a cobrança de cada ciclo. `paymentCreationMode: "SUBSCRIPTION"` responde 501.

Dois erros que vale testar:

- Liberar a assinatura no `PAYMENT_RECEIVED`. O primeiro Pix pode cair sem o banco confirmar a autorização. Espere o `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_ACTIVATED`.
- Esperar `PAYMENT_RECEIVED` nos meses seguintes. O débito pago chega como `PAYMENT_CONFIRMED`.

## A prova do webhook

```bash
npx maquininha prova --webhook http://localhost:3000/webhook
```

Se a maquininha já estiver ligada, a prova usa a que está aberta. Senão, liga uma só para isso, no mesmo endereço.

```
  Mercado Pago

  ok       Pagamento aprovado    Respondeu 200.
  ok       Tempo de resposta     O aviso mais lento levou 41 ms.
  atenção  Aviso falso           Seu sistema respondeu 200 a um aviso falso. Confira se o pedido continuou sem pagamento.
  confira  Aviso repetido        Respondeu aos dois. O pedido tem de ter sido liberado uma vez só.
  confira  Avisos fora de ordem  Respondeu aos dois. O pedido tem de ter continuado pago.
```

O comando termina com erro quando algum aviso falha, então serve também nos testes automáticos. Responder 200 a um aviso falso só gera "atenção", porque o seu sistema pode ter ignorado o aviso. Para isso também terminar com erro, use `--estrito`: aí só passa quem recusa, com 401 ou outra resposta 4xx. Onde aparece "confira", só você consegue dizer se o pedido ficou certo: a maquininha vê a resposta do seu sistema, não o banco de dados dele.

## Nos seus testes

```js
import { start } from 'maquininha'

const maquininha = await start({ port: 0, webhook: 'http://localhost:3000/webhook' })

// ...seu sistema cria a cobrança em maquininha.url...
const [cobranca] = maquininha.simulator.charges.values()
await maquininha.simulator.act(cobranca.key, 'pay', 'duplicate')

await maquininha.close()
```

Ações: `pay`, `refuse`, `refund`, `expire`, `cancel`. Avisos: `normal`, `duplicate`, `late`, `lost`, `forged`, `disorder`.

No Pix Automático, use as autorizações:

```js
const [assinatura] = maquininha.simulator.authorizations.values()
await maquininha.simulator.advance(assinatura.key, 'approve')
await maquininha.simulator.advance(assinatura.key, 'next')
await maquininha.simulator.advance(assinatura.key, 'pay', 'duplicate')
```

Passos: `approve`, `refuse` e `expire` na autorização; `next`, `pay`, `fail`, `retry` e `cancel` depois que ela fica ativa.

## O que ela simula

**Mercado Pago:** criar, consultar, buscar e cancelar pagamentos, estorno total e parcial, `X-Idempotency-Key`, tokens de cartão com os nomes de teste oficiais (`APRO`, `FUND`, `SECU`...) e avisos com `x-signature`, conferidos com o validador da biblioteca oficial. No Checkout Pro: criar, consultar, buscar e alterar preferências, página de pagamento, `back_urls`, `auto_return`, vencimento, frete e tipos de pagamento excluídos.

**Asaas:** clientes, cobranças (Pix, boleto e cartão), QR Code, estorno, exclusão, recebimento em dinheiro, confirmação do sandbox e avisos com `asaas-access-token`. No Pix Automático: autorizações, instruções de pagamento e retentativas.

No Asaas, um boleto pago envia `PAYMENT_CONFIRMED` e depois `PAYMENT_RECEIVED`, como no serviço real: libere o pedido em um só dos dois, ou confira se ele já foi liberado. O cartão para no `PAYMENT_CONFIRMED`; no serviço real, o `PAYMENT_RECEIVED` chega quando o dinheiro cai.

Os endereços `invoiceUrl`, `bankSlipUrl` e `ticket_url` imitam os do serviço real e não abrem nada: se a sua loja manda o cliente para um deles, o navegador sai do seu computador.

O que ainda não existe aqui responde 501 com o nome da rota. Orders, `merchant_orders`, as assinaturas de `/v3/subscriptions`, captura posterior e o parcelamento do Asaas estão nessa lista. Campos que ela não conhece são ignorados.

### Um erro comum que ela aponta

Se o seu sistema repetir uma `X-Idempotency-Key` com dados diferentes, a bobina avisa. A biblioteca oficial de Node faz isso sozinha: depois de um pagamento com chave própria, os seguintes saem com a mesma chave ([relatado aqui](https://github.com/mercadopago/sdk-nodejs/issues/481)).

## Onde ela pode ser diferente do serviço real

A maquininha segue a documentação pública. Estas são as diferenças que conhecemos e o que ela supõe onde a documentação não diz:

- O Mercado Pago envia `payment.updated` quando um pagamento muda.
- Um Pix que ninguém paga vence sozinho no `date_of_expiration`, ou em 24 horas, e gera um `payment.updated`. O serviço real só aceita prazos de 30 minutos a 30 dias; aqui vale qualquer um, para você testar com poucos segundos. Prazos acima de 24 dias não vencem sozinhos.
- No Checkout Pro, só o cartão aprovado volta sozinho para a loja. Aqui isso leva 5 segundos; no serviço real, até 40.
- As `back_urls` com `http` funcionam aqui. O Mercado Pago de verdade descarta essas: use `https`.
- `auto_return` sem `back_urls.success` dá erro. A documentação não fala desse caso.
- O formato das mensagens de erro do Mercado Pago, e a resposta a uma chave repetida com dados novos.
- Valores com mais de duas casas são arredondados para centavos, com meio centavo para cima: `1.1 * 3` vira 3,30. O Mercado Pago documenta no máximo duas, então a bobina avisa. Menos de meio centavo é recusado.
- O tempo que o Asaas espera por uma resposta: 10 segundos.
- Depois de 15 falhas seguidas, o Asaas para a fila até você reativar. Aqui a bobina avisa que isso aconteceria, e os avisos continuam saindo.
- O Asaas diz em uma página que aceita qualquer resposta 2xx e em outra que aceita só 200. Ela mostra "atenção" quando vem outro 2xx.

No Pix Automático, a documentação do Asaas deixa estes pontos em aberto, e a maquininha supõe:

- Uma cobrança recusada gera `PAYMENT_OVERDUE`: na hora, sem retentativas; com elas, depois da última ou quando o ciclo vira.
- O banco aceita todo agendamento, menos quando o valor é diferente do `value` da autorização (`AMOUNT_MISMATCH`).
- Uma cobrança criada fora do prazo de 2 a 10 dias úteis antes do vencimento é aceita, com um alerta na bobina. A conta ignora feriados.
- A retentativa precisa de uma data depois da tentativa anterior, e aceita o id de qualquer instrução recusada daquela cobrança.
- Remover a cobrança cancela a instrução dela. Cancelar a autorização não muda a cobrança em aberto.
- Só dá para cancelar pela API uma autorização ativa, e o motivo fica `REQUESTED_BY_RECEIVER_USER`.
- O aviso de instrução traz o objeto completo da API. O exemplo da documentação mostra só uma parte.
- As mensagens e os códigos de erro, menos o de retentativa não permitida.

E simplifica: o banco responde ao agendamento na hora, os meses passam quando você manda, sem relógio, e não há os limites de horário (22h e 23h59), a tentativa extra do banco no mesmo dia, o evento de elegibilidade nem o split. O QR Code é um Pix comum de teste.

Ela também não cobra taxas. Antes de vender de verdade, faça um teste no ambiente oficial do serviço.

## Segurança

- Só o seu computador acessa o painel, a menos que você use `--host`. Sites abertos no mesmo navegador são barrados.
- Os códigos Pix têm uma chave que não existe. Nenhum banco consegue pagar.
- Nada sai do seu computador, a não ser os avisos para o endereço que você escolheu.
- Nada é gravado em disco. Do número do cartão, só ficam os quatro últimos dígitos.

## Opções

```
-w, --webhook URL        onde o seu sistema recebe os avisos
    --webhook-asaas URL  usa outro endereço para o Asaas
-p, --porta N            porta do simulador (padrão: 4040)
    --host H             endereço de escuta (padrão: 127.0.0.1)
    --atraso N           segundos de espera de um aviso atrasado (padrão: 10)
    --servico S          na prova: mercadopago ou asaas (padrão: os dois)
    --estrito            na prova: termina com erro se o aviso falso não for recusado
    --sem-abrir          não abre o painel no navegador
```

Precisa do Node 22.18 ou mais novo.

## Contribuir

Faltou uma rota, um serviço ou um jeito de o aviso dar errado? [Abra uma issue](https://github.com/marden-melo/maquininha/issues) ou veja [como contribuir](https://github.com/marden-melo/maquininha/blob/main/CONTRIBUTING.md). Código e conversa podem ser em português.

## Apoiar

A maquininha é grátis e vai continuar assim. Se ela economizou o seu tempo, você pode [apoiar pelo Mercado Pago](https://link.mercadopago.com.br/hangup), com qualquer valor, ou pelo [GitHub Sponsors](https://github.com/sponsors/marden-melo), que aceita gente de qualquer país. Também ajuda deixar uma estrela, para que mais gente a encontre.

## Licença

MIT. As fontes do painel usam a [SIL Open Font License](https://github.com/marden-melo/maquininha/blob/main/panel/FONTS-LICENSE.txt).

Projeto independente, sem vínculo com o Mercado Pago nem com o Asaas.
