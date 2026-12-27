# Mudanças

## A publicar

- O `maquininha/register` vale também para os processos do Node.js que o seu sistema abre. Antes, um `spawn('node', ...)` chamava o Mercado Pago e o Asaas de verdade.
- Um boleto pago do Asaas envia `PAYMENT_CONFIRMED` e depois `PAYMENT_RECEIVED`. Antes, só o segundo.
- Um pagamento com cartão no Mercado Pago sem `installments` é recusado, com o código 4004.
- A bobina avisa quando um boleto do Mercado Pago vem sem o endereço completo do cliente.

## 0.4.0

- Estornar tudo funciona com valores que sobram casas, como `1.1 * 3`, que o JavaScript guarda como 3,3000000000000003. Antes, a cobrança ficava estornada em parte para sempre, no Mercado Pago e no Asaas.
- No Pix Automático, essa mesma sobra não faz mais o banco recusar a cobrança com `AMOUNT_MISMATCH`.
- Meio centavo é arredondado para cima: R$ 2,01 em duas parcelas mostra 1,01 por parcela, e não 1,00.
- A bobina avisa quando o `transaction_amount` do Mercado Pago tem mais de duas casas decimais.
- Receber em dinheiro uma cobrança de cartão do Asaas, ou de um mês do Pix Automático, envia `PAYMENT_RECEIVED`. Antes, saía `PAYMENT_CONFIRMED`.
- Uma cobrança ou um estorno de menos de meio centavo é recusado. Antes, saía um Pix de R$ 0,00.
- Busca de preferências do Checkout Pro, em `GET /checkout/preferences/search` ([#4](https://github.com/marden-melo/maquininha/issues/4)).

## 0.3.0

- O `maquininha/register` barra o que não consegue desviar: o pacote `undici` usado direto, o `node:http2` e outras conexões para o Mercado Pago e o Asaas saíam para o serviço de verdade, sem aviso.
- Um `fetch` malfeito ou uma conexão cortada mantém o próprio erro. Antes, virava "Não encontrei a maquininha".
- `maquininha prova --estrito` termina com erro quando o seu sistema não recusa o aviso falso.
- O Pix do Mercado Pago vence sozinho no `date_of_expiration`. Antes, continuava pendente e ainda podia ser pago.
- A busca de pagamentos do Mercado Pago não perde resultados com `limit` ou `offset` negativo.
- A bobina avisa quando o Asaas pararia a fila: depois de 15 avisos seguidos com falha.

## 0.2.0

- Pix Automático do Asaas, no modo `MANUAL`: criar, listar, consultar e cancelar autorizações, consultar as instruções de pagamento e pedir retentativas.
- No painel, "Todo mês" cria uma assinatura. As teclas aprovam, recusam, passam para o próximo mês e tentam de novo, e cada cobrança vira uma folha com o seu carimbo.
- Os avisos de cada passo também podem chegar repetidos, atrasados, perdidos, falsos ou fora de ordem.
- `simulator.authorizations` e `simulator.advance()` para usar tudo isso nos seus testes.

## 0.1.1

- Aceita CNPJ com letras e confere o documento também ao atualizar um cliente.

## 0.1.0

- Primeira versão: Mercado Pago, Checkout Pro e Asaas no seu computador.
