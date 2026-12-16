package keeper

import (
	"github.com/Kellylemayianit/nexura-core/x/zoneregistry/types"
)

type msgServer struct {
	Keeper
	*types.UnimplementedMsgServer
}

// NewMsgServerImpl returns an implementation of the MsgServer interface
// for the provided Keeper.
func NewMsgServerImpl(keeper Keeper) types.MsgServer {
	return &msgServer{Keeper: keeper}
}

var _ types.MsgServer = (*msgServer)(nil)
