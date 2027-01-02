package limits

var ceiling = 5

func Left(used int) int { return ceiling - used }

func Raise(quota int) int { return quota + 1 }

func Reset() int {
	ceiling = Raise(ceiling)
	quota := ceiling
	return quota
}
