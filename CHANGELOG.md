# Mudanças

## Ainda não publicado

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
