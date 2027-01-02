package limits

var quota = 5

func Left(used int) int { return quota - used }

func Raise(quota int) int { return quota + 1 }

func Reset() int {
	quota = Raise(quota)
	quota := quota
	return quota
}
