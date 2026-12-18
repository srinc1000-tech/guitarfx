package com.brainjar.fx

import android.app.Activity
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClient.BillingResponseCode
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams

/**
 * Lobotone Pro: one Google Play one-time product ("lobotone_pro").
 * state: "pro" | "free" | "pending" | "unavailable" (no Google Play, e.g. a sideloaded test build).
 * The last known "owned" answer is cached so Pro works offline.
 */
class Billing(private val act: Activity, private val onChange: (String) -> Unit) : PurchasesUpdatedListener {
    companion object { const val PRO_ID = "lobotone_pro" }

    private val prefs = act.getSharedPreferences("pro", Activity.MODE_PRIVATE)
    @Volatile var state: String = if (prefs.getBoolean("owned", false)) "pro" else "unavailable"
        private set
    @Volatile var price: String = ""
        private set
    @Volatile private var details: ProductDetails? = null

    private val client: BillingClient = BillingClient.newBuilder(act)
        .setListener(this)
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .enableAutoServiceReconnection()
        .build()

    init { connect() }

    private fun set(s: String) { if (s != state) { state = s; onChange(s) } }

    private fun connect() {
        client.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(r: BillingResult) {
                if (r.responseCode != BillingResponseCode.OK) return
                if (state == "unavailable") set("free")
                queryDetails(); refresh()
            }
            override fun onBillingServiceDisconnected() {}
        })
    }

    private fun queryDetails() {
        val product = QueryProductDetailsParams.Product.newBuilder()
            .setProductId(PRO_ID).setProductType(BillingClient.ProductType.INAPP).build()
        val params = QueryProductDetailsParams.newBuilder().setProductList(listOf(product)).build()
        client.queryProductDetailsAsync(params) { r, result ->
            if (r.responseCode == BillingResponseCode.OK) {
                details = result.productDetailsList.firstOrNull()
                price = details?.oneTimePurchaseOfferDetails?.formattedPrice ?: ""
                onChange(state) // let the page show the price
            }
        }
    }

    /** Asks Google Play what this account owns (also used for "Restore purchase"). */
    fun refresh() {
        if (!client.isReady) { connect(); return }
        val params = QueryPurchasesParams.newBuilder().setProductType(BillingClient.ProductType.INAPP).build()
        client.queryPurchasesAsync(params) { r, purchases ->
            if (r.responseCode == BillingResponseCode.OK) handle(purchases, fromQuery = true)
        }
    }

    /** "started" or "unavailable" */
    fun buy(): String {
        val d = details ?: run { if (client.isReady) queryDetails() else connect(); return "unavailable" }
        act.runOnUiThread {
            val p = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(d).build()
            client.launchBillingFlow(act, BillingFlowParams.newBuilder().setProductDetailsParamsList(listOf(p)).build())
        }
        return "started"
    }

    override fun onPurchasesUpdated(r: BillingResult, purchases: MutableList<Purchase>?) {
        when (r.responseCode) {
            BillingResponseCode.OK -> handle(purchases ?: emptyList(), fromQuery = false)
            BillingResponseCode.ITEM_ALREADY_OWNED -> refresh()
            else -> onChange(state) // cancelled or failed: page re-enables its button
        }
    }

    private fun handle(purchases: List<Purchase>, fromQuery: Boolean) {
        val mine = purchases.filter { PRO_ID in it.products }
        val bought = mine.firstOrNull { it.purchaseState == Purchase.PurchaseState.PURCHASED }
        when {
            bought != null -> {
                if (!bought.isAcknowledged) { // must be acknowledged within 3 days or Google refunds it
                    client.acknowledgePurchase(
                        AcknowledgePurchaseParams.newBuilder().setPurchaseToken(bought.purchaseToken).build()
                    ) { }
                }
                prefs.edit().putBoolean("owned", true).apply()
                set("pro")
            }
            mine.any { it.purchaseState == Purchase.PurchaseState.PENDING } -> set("pending")
            fromQuery -> { // Google says nothing is owned (never bought, or refunded)
                prefs.edit().putBoolean("owned", false).apply()
                set("free")
            }
        }
    }
}
