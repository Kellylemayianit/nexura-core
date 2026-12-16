package keeper

import (
	"github.com/Kellylemayianit/nexura-core/x/ramp/types"
)

var _ types.QueryServer = (*Keeper)(nil)
