package limits

const Ceiling = 5

func Left(used int) int { return Ceiling - used }

func Shadow() int {
	Quota := 1
	return Quota
}
