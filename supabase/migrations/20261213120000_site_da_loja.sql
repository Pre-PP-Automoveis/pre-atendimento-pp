-- Site da loja (13/12/2026, Kauan): quando o lead pede catálogo, lista ou "as fotos de todos", a Bia manda o site com o
-- estoque completo. É o único link que ela escreve; os outros continuam saindo do texto (semLinks, conversa.ts).
alter table pa_lojas add column if not exists site text;
update pa_lojas set site = 'https://ppautomoveis.com.br/' where slug = 'pp-automoveis';
