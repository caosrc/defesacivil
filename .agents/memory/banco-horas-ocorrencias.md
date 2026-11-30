---
name: Banco de horas — ocorrências automáticas
description: Regras e implementação das horas extras automáticas geradas por ocorrências na Escala.
---

## Regra vigente (Nov 2026)

- **Dias úteis:** contam as horas da ocorrência entre 17h e 7h, mesmo que o agente não esteja escalado para sobreaviso; multiplicador padrão ×1,5.
- **Sábado:** todas as horas contam, com multiplicador padrão ×1,5.
- **Domingo e feriado** (fixo ou municipal): todas as horas contam, com multiplicador padrão ×2.
- O nível de risco não altera o multiplicador; somente o dia e o horário da ocorrência determinam as horas e o fator.
- Os percentuais equivalentes seguem configuráveis pelos gestores; os padrões são 50% para sobreaviso/sábado e 100% para domingo/feriado.

**Why:** o usuário definiu esta regra para as ocorrências e pediu confirmação dos multiplicadores e horários incluídos.

## Onde fica cada peça

- `src/horasUtils.ts` → `calcularHorasOcorrenciaBanco()`: retorna as **horas qualificadas brutas** (sem multiplicador)
  - Domingo/feriado: `calcularHorasTotal` (todas as horas)
  - Sábado/domingo/feriado: duração total; dias úteis: horas qualificadas 17h–7h
- `src/components/EscalaAgentes.tsx` → `computarHorasOcorrencias()`: aplica o multiplicador
  - Sábado, domingo ou feriado → duração total; dia útil → horas qualificadas
  - `nivel_risco === 'alto'` → multiplicador = `1 + percDomFer/100` (padrão ×2)
  - Sábado usa `percSabado`; dia útil usa `percSobreaviso` (padrão ×1,5)
- `src/components/NovaOcorrencia.tsx` e `DetalheOcorrencia.tsx`: salvam `horas_sobreaviso` = horas brutas **sem** multiplicador

## Gotchas

- O campo `horas_sobreaviso` no banco **não** deve ter o multiplicador pré-aplicado — o multiplicador é aplicado somente em EscalaAgentes.tsx na hora de exibir
- Dados históricos no Supabase de Junho/2026 foram salvos com `horas_sobreaviso = horas_total` (sem filtro 17h-7h) — compatível com a nova lógica pois domingo/feriado usa `horas_total` de qualquer jeito
- Prop `ocorrencias?: Ocorrencia[]` em BancoHorasAgente/BancoHorasMoises — sempre verificar se está sendo propagada de App.tsx

**How to apply:** ao mexer em BancoHorasAgente ou BancoHorasMoises, sempre checar se `ocorrencias` está sendo propagado corretamente como prop. Ao alterar regras de multiplicador, alterar `computarHorasOcorrencias` em EscalaAgentes.tsx.
