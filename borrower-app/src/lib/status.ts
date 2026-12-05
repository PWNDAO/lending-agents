// PWN v1.3 SimpleLoan status codes, as getLOAN reports them. A repaid-and-claimed loan reads as 0 (zeroed struct).
export function loanStatus(status: number): { label: string; tag: string } {
	switch (status) {
		case 2:
			return { label: 'Running', tag: 'tag tag-accent' };
		case 3:
			return { label: 'Repaid, lender to claim', tag: 'tag tag-accent-2' };
		case 4:
			return { label: 'Defaulted', tag: 'tag tag-failed' };
		case 0:
			return { label: 'Closed', tag: 'tag tag-neutral' };
		default:
			return { label: `Status ${status}`, tag: 'tag tag-neutral' };
	}
}
