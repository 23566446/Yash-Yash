(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.YashYashSettlement = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    function roundToTenths(value) {
        return Math.round((value + (value >= 0 ? Number.EPSILON : -Number.EPSILON)) * 10);
    }

    function reconcileBalances(balances, tolerance = 0.1) {
        let creditors = [];
        let debtors = [];
        const entries = balances instanceof Map ? balances.entries() : Object.entries(balances || {});

        for (const [account, rawBalance] of entries) {
            const balance = Number(rawBalance);
            if (!Number.isFinite(balance)) continue;
            if (balance > tolerance) {
                const tenths = roundToTenths(balance);
                if (tenths > 0) creditors.push({ account, tenths });
            } else if (balance < -tolerance) {
                const tenths = roundToTenths(-balance);
                if (tenths > 0) debtors.push({ account, tenths });
            }
        }

        creditors.sort((a, b) => String(a.account).localeCompare(String(b.account)));
        debtors.sort((a, b) => String(a.account).localeCompare(String(b.account)));

        if (creditors.length === 0 || debtors.length === 0) {
            creditors = [];
            debtors = [];
        } else {
            const totalReceivableTenths = creditors.reduce((sum, item) => sum + item.tenths, 0);
            const totalPayableTenths = debtors.reduce((sum, item) => sum + item.tenths, 0);
            const diffTenths = totalReceivableTenths - totalPayableTenths;

            if (diffTenths !== 0) {
                const largestDebtor = debtors.reduce((best, item) => (item.tenths > best.tenths ? item : best), debtors[0]);
                const largestCreditor = creditors.reduce((best, item) => (item.tenths > best.tenths ? item : best), creditors[0]);
                if (largestDebtor.tenths + diffTenths > 0) {
                    largestDebtor.tenths += diffTenths;
                } else if (largestCreditor.tenths - diffTenths > 0) {
                    largestCreditor.tenths -= diffTenths;
                }
            }
        }

        const reconciled = new Map();
        creditors.forEach(item => reconciled.set(item.account, item.tenths / 10));
        debtors.forEach(item => reconciled.set(item.account, -(item.tenths / 10)));

        return {
            creditors: creditors.map(item => ({ account: item.account, amount: item.tenths / 10, tenths: item.tenths })),
            debtors: debtors.map(item => ({ account: item.account, amount: item.tenths / 10, tenths: item.tenths })),
            balances: reconciled,
            totalReceivable: creditors.reduce((sum, item) => sum + item.tenths, 0) / 10,
            totalPayable: debtors.reduce((sum, item) => sum + item.tenths, 0) / 10
        };
    }

    function computeBalancesByCurrency(expenses, participants = []) {
        const balancesByCurrency = new Map();
        const normalizeCurrency = value => {
            const currency = typeof value === 'string' ? value.trim().toUpperCase() : '';
            return currency || 'UNKNOWN';
        };
        const getBalances = currency => {
            if (!balancesByCurrency.has(currency)) {
                const balances = new Map();
                (Array.isArray(participants) ? participants : []).forEach(acc => balances.set(acc, 0));
                balancesByCurrency.set(currency, balances);
            }
            return balancesByCurrency.get(currency);
        };

        (Array.isArray(expenses) ? expenses : []).forEach(e => {
            const amount = Number(e?.amount);
            const splitWith = Array.isArray(e?.splitWith) ? e.splitWith : [];
            if (!Number.isFinite(amount) || splitWith.length === 0) return;
            const balances = getBalances(normalizeCurrency(e.currency));
            const perPerson = amount / splitWith.length;
            balances.set(e.payer, (balances.get(e.payer) ?? 0) + amount);
            splitWith.forEach(acc => {
                balances.set(acc, (balances.get(acc) ?? 0) - perPerson);
            });
        });

        return balancesByCurrency;
    }

    function calculateSettlements(balances, tolerance = 0.1) {
        const { creditors, debtors } = reconcileBalances(balances, tolerance);
        const transfers = [];
        let creditorIndex = 0;
        let debtorIndex = 0;
        while (creditorIndex < creditors.length && debtorIndex < debtors.length) {
            const creditor = creditors[creditorIndex];
            const debtor = debtors[debtorIndex];
            const amountTenths = Math.min(creditor.tenths, debtor.tenths);
            if (amountTenths > 0) {
                transfers.push({
                    from: debtor.account,
                    to: creditor.account,
                    amount: amountTenths / 10
                });
            }
            creditor.tenths -= amountTenths;
            debtor.tenths -= amountTenths;
            if (creditor.tenths === 0) creditorIndex++;
            if (debtor.tenths === 0) debtorIndex++;
        }
        return transfers;
    }

    return { calculateSettlements, reconcileBalances, computeBalancesByCurrency };
}));
