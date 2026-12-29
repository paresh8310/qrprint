import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { shopLink, supabase } from '../supabase'
import { approveRequest, claimRequestForBrowser, getShop, getRequests, setShopRates, type Order, type RequestGroup, type Shop, type ShopPublic } from '../api'
import { Link } from '../router'

export default function Dashboard() {
  return <div>test</div>
}