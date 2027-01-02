package limits

const Quota = 5

func Left(used int) int { return Quota - used }

func Shadow() int {
	Quota := 1
	return Quota
}
