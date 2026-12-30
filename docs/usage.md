# Using the app

1. Drop one or more statements. Different banks can go in the same upload.
2. Map any vendor the app does not know yet.
3. Optionally choose a cut date, and exclude single transactions.
4. Approve the import. Nothing is written to Toshl before that.

## Statements

| Statement | Notes |
|---|---|
| Amex card | Payments are skipped |
| Wealthsimple card | Payments and unfinished transactions are skipped |
| Wealthsimple chequing, monthly | The file name must contain the account ID (`WK...CAD`) or an owner's name |
| Wealthsimple chequing, activities | Can hold several accounts |
| Wealthsimple chequing, partial | Only salary deposits are imported |
| Wise | Outgoing payments, in their own currency |
| Canonical JSON | A list of `{ "vendor", "amount", "date" }` |

Chequing accounts must be listed under an owner in Settings. Card payments and internal transfers are skipped, because
the purchases are already on the card statement. **View skipped** on the review page shows every skipped row and why.

If one file cannot be read, the whole upload is rejected and the message names the file.

## Wise and chequing together

A chequing payment to Wise can mean two things:

- **It paid for something on the Wise statement.** That purchase is already there, so exclude the chequing row.
- **It was sent straight to someone** and never appears on the Wise statement. Keep the chequing row, as it is the only
  record.

The statement does not say which one it is. Type `wise` in the filter on the review page to find them.

The same care applies to any two statements that cover the same transactions, such as a partial and a monthly chequing
export. Duplicates are checked against Toshl, not between files.

## Mapping vendors

- **Stage mapping** keeps a draft in the browser. **Save all mappings** saves every draft at once. If one is invalid,
  none are saved, and the card says why.
- Drafts are lost when the page is reloaded.
- The first tag stands for the vendor, and duplicate checks use it. Changing it on an existing mapping makes older
  entries look new.
- A new mapping matches exactly the vendor it was made for. To cover several, change its match pattern, a regular
  expression. `^RIDE` matches everything that starts with "RIDE".
- A vendor that both takes and sends money, such as a friend in your chequing account, can have an expense and an income
  category. Without an income category, money coming in is a refund.
- New tags become lowercase. Tags that already exist keep their casing.

## Cut date and exclusions

- The cut date is inclusive: transactions on that day are kept.
- Excluded rows stay visible, and are left out of the totals and the import. They survive a cut date or mapping change.

## If something changed

An import is refused if the cut date, a mapping or a setting changed after the preview you approved. If a change fails
halfway, the page asks you to refresh the preview before you can approve it.

## If an import stops

Press **Retry**, or come back later and press **Resume** on the first page. Entries that were already saved are not
created again. An unfinished import can be resumed for 24 hours after its upload. After that, upload the statement again; saved entries are
skipped as duplicates.
