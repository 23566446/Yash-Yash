(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.YashYashTripOrder = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
    function localDateKey(date = new Date()) {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }

    function daysUntilDate(dateString, now = new Date()) {
        const [year, month, day] = dateString.split('-').map(Number);
        const targetDay = Date.UTC(year, month - 1, day);
        const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
        return Math.round((targetDay - today) / 86400000);
    }

    function sortUpcomingTrips(trips, today) {
        return trips.filter(trip => trip.endDate >= today).sort((a, b) => {
            const aOngoing = a.startDate <= today;
            const bOngoing = b.startDate <= today;
            if (aOngoing !== bOngoing) return aOngoing ? -1 : 1;
            const firstDate = aOngoing ? 'endDate' : 'startDate';
            return String(a[firstDate]).localeCompare(String(b[firstDate]))
                || String(a.startDate).localeCompare(String(b.startDate))
                || String(a.endDate).localeCompare(String(b.endDate))
                || String(a._id ?? '').localeCompare(String(b._id ?? ''));
        });
    }

    function tripDayLabel(startDate, dayIndex, includeWeekday = true) {
        const [year, month, day] = startDate.split('-').map(Number);
        const date = new Date(Date.UTC(year, month - 1, day + dayIndex));
        const monthDay = `${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
        return includeWeekday ? `${monthDay} 星期${'日一二三四五六'[date.getUTCDay()]}` : monthDay;
    }

    function taiwanDateKey(date = new Date()) {
        const taiwanTime = new Date(date.getTime() + 8 * 60 * 60 * 1000);
        const year = taiwanTime.getUTCFullYear();
        const month = String(taiwanTime.getUTCMonth() + 1).padStart(2, '0');
        const day = String(taiwanTime.getUTCDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    function normalizeDateKey(value) {
        if (typeof value !== 'string') return '';
        const match = value.trim().match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
        return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
    }

    function isProposalExpired(proposal, today = taiwanDateKey()) {
        const endKey = normalizeDateKey(proposal?.end ?? proposal?.endDate);
        if (!endKey) return false;
        return endKey < today;
    }

    function getProposalDisplayStatus(proposal, today = taiwanDateKey()) {
        if (isProposalExpired(proposal, today)) return 'expired';
        return proposal?.status === 'pending' ? 'pending' : 'voting';
    }

    function partitionProposals(proposals, today = taiwanDateKey()) {
        const active = [];
        const expired = [];
        for (const proposal of Array.isArray(proposals) ? proposals : []) {
            if (isProposalExpired(proposal, today)) expired.push(proposal);
            else active.push(proposal);
        }
        return { active, expired };
    }

    return {
        sortUpcomingTrips,
        localDateKey,
        taiwanDateKey,
        daysUntilDate,
        tripDayLabel,
        isProposalExpired,
        getProposalDisplayStatus,
        partitionProposals
    };
}));
