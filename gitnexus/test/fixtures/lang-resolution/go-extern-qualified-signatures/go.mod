module example.com/extqual

go 1.22

require github.com/foo/bar/v2 v2.0.0

replace github.com/foo/bar/v2 => ../../../../tools/compiler-conformance/go/testdata/bar-v2
