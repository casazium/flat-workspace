# Demo: totals under a table's columns

About 2 minutes. The decision is [0172](../decisions/0172-column-totals.md).

## Set up

As in the [M2 demo](m2-sync.md#set-up). Make a database with four rows, a number property named Cost and a checkbox named Paid, and fill them in.

## Steps

1. **Add a sum.** Click the Cost heading and choose **Total**, then **Sum**. A line appears at the foot of the table.
2. **Add more from the line.** Press **Add total** under Paid and choose **Checked**; under the names, choose **Number of rows**.
3. **Change a cost.** The sum follows.
4. **Filter.** Add a filter on Paid. The figures are for the rows shown, and the line says "2 of 4 rows".
5. **On another device**, open the same table: the same totals are there. As a guest who can only view, choose another: nobody else sees it.
6. **Take them away.** Choose **None** for each: with the last, the line goes.
